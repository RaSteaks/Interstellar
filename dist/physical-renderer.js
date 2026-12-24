"use strict";

(() => {
  // Programs submitted by precompile() wait here for create() on that context.
  const submitted=new WeakMap();
  function create({canvas,state,onNeedsFrame,onStatus,onDatasetReady,onDataProgress,verification={}},submitOnly=false) {
    const gl=canvas.getContext("webgl2",{alpha:false,antialias:false,powerPreference:"high-performance"});
    if(!gl||!gl.getExtension("EXT_color_buffer_float"))return null;
    const parallel=submitOnly?gl.getExtension("KHR_parallel_shader_compile"):null;
    if(submitOnly&&!parallel)return null;
    const R=globalThis.BlackHoleRelativity,A=globalThis.BlackHoleAstrophysics,P=globalThis.BlackHolePlasma;
    const floatLinear=Boolean(gl.getExtension("OES_texture_float_linear"));
    const gpuTimer=verification.disableTimers?null:gl.getExtension("EXT_disjoint_timer_query_webgl2");
    // Idle drift is quantized to this screen displacement (CSS px) per retrace, so
    // the ambient motion stays continuous at a few retraces per second instead of
    // one retrace per frame. See driftStep in render().
    const DRIFT_RETRACE_PIXELS=12;
    // Outside this radius the visible afterglow ring is reconstructed entirely
    // on the output grid. Start sampling its physical edge before the blend.
    const FULL_PORTRAIT_DISTANCE=44;
    const STATIC_JITTER=[[-.25,-.25],[.25,-.25],[-.25,.25],[.25,.25]];
    const metrics={mode:"webgl2-volume-grrt",frames:0,geodesicBuilds:0,traceWidth:0,traceHeight:0,traceQuality:"interactive",raySamples:0,unfinishedRays:0,invalidRays:0,observerDistance:80,observerKind:"infall",horizonFade:0,stokes:true,timeDependent:true,fluid:"thermal",dataStatus:"idle",dataProgress:null,frameMs:0,sourceParticles:0,historyEndTime:800,latestSimulationTime:800,observationTime:null,solverProgressTime:800,solverStepRate:0,continuationStatus:"idle",cacheSlots:globalThis.BlackHoleRendererData.MAX_DYNAMIC_SLOTS,historyMissing:false};
    const shaders=globalThis.BlackHoleRendererShaders.sources(verification,floatLinear),diskStyles=shaders.diskStyles;
    const resources=[];
    // Submit all links sharing a vertex shader before the first blocking
    // status query, so the driver can overlap compilation of the passes.
    function compile(type,source){
      const shader=gl.createShader(type);
      gl.shaderSource(shader,source);gl.compileShader(shader);
      return shader;
    }
    function submitPrograms(vertexSource,fragments,varyings){
      const vs=compile(gl.VERTEX_SHADER,vertexSource);
      const pending=Object.entries(fragments).map(([name,source])=>{
        const p=gl.createProgram(),fs=compile(gl.FRAGMENT_SHADER,source);
        gl.attachShader(p,vs);gl.attachShader(p,fs);
        if(varyings)gl.transformFeedbackVaryings(p,varyings,gl.INTERLEAVED_ATTRIBS);
        gl.linkProgram(p);
        return {name,p,fs};
      });
      return {vs,pending};
    }
    function linkPrograms({vs,pending}){
      const result={};
      try{
        for(const {name,p,fs} of pending){
          if(!gl.getProgramParameter(p,gl.LINK_STATUS)){
            const error=[gl.getProgramInfoLog(p),gl.getShaderInfoLog(vs),gl.getShaderInfoLog(fs)].filter(Boolean).join("\n");
            throw new Error(error||"Physical renderer shader link failed: "+name);
          }
          const u={},count=gl.getProgramParameter(p,gl.ACTIVE_UNIFORMS);
          for(let i=0;i<count;i++){
            const uniform=gl.getActiveUniform(p,i).name;
            u[uniform.replace(/\[0\]$/,"")]=gl.getUniformLocation(p,uniform);
          }
          result[name]={p,u};
        }
      }catch(error){
        for(const item of pending)gl.deleteProgram(item.p);
        throw error;
      }finally{
        gl.deleteShader(vs);
        for(const item of pending)gl.deleteShader(item.fs);
      }
      for(const {p} of pending)resources.push(()=>gl.deleteProgram(p));
      return result;
    }
    const imagePrograms=submitted.get(gl)||submitPrograms(shaders.vertex,shaders.programs);
    if(submitOnly){
      submitted.set(gl,imagePrograms);
      return ()=>imagePrograms.pending.every(({p})=>gl.getProgramParameter(p,parallel.COMPLETION_STATUS_KHR));
    }
    submitted.delete(gl);
    const {traceProgram,scalarProgram,displayProgram,glowPrefilterProgram,glowDownProgram,glowUpProgram,skyProgram,skyBakeProgram,accumulateProgram,resolveProgram}=linkPrograms(imagePrograms);
    let volumeProgram=null,rayBuffers=null;
    // Two 3 MiB buffers bound both memory and the longest individual draw.
    // Each transform-feedback record is 12 vec4s in vertex location order,
    // with the transfer matrix occupying four consecutive locations.
    const VOLUME_BATCH=16384,VOLUME_STEPS=verification.forceSingleVolumePass?4096:128;
    const rayVaryings=["nextX","nextP","nextTotal","nextStokes","nextStatus","nextFlags","nextTransfer","nextHorizontal","nextVertical"];
    function createRayBuffer(){
      const buffer=gl.createBuffer(),vao=gl.createVertexArray();
      resources.push(()=>{gl.deleteVertexArray(vao);gl.deleteBuffer(buffer);});
      if(!buffer||!vao)throw new Error(`Cannot allocate volume ray storage (WebGL ${gl.getError()})`);
      const slots=12,vectorBytes=4*Float32Array.BYTES_PER_ELEMENT,stride=slots*vectorBytes;
      gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      try{
        gl.bufferData(gl.ARRAY_BUFFER,stride*VOLUME_BATCH,gl.DYNAMIC_COPY);
        for(let i=0;i<slots;i++){
          gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,4,gl.FLOAT,false,stride,i*vectorBytes);
        }
        const error=gl.getError();
        if(error!==gl.NO_ERROR)throw new Error(`Cannot initialize volume ray storage (WebGL ${error})`);
      }finally{
        gl.bindVertexArray(null);gl.bindBuffer(gl.ARRAY_BUFFER,null);
      }
      return {buffer,vao};
    }
    function prepareVolumeProgram(){
      // The program and its two buffers are created synchronously as a unit.
      // Roll back only this attempt so a reset cannot reuse an empty buffer
      // and the full-screen passes remain available to other presets.
      const start=resources.length;
      try{
        const buffers=[createRayBuffer(),createRayBuffer()];
        const program=linkPrograms(submitPrograms(shaders.volumeVertex,{volume:shaders.volumeFragment},rayVaryings)).volume;
        rayBuffers=buffers;
        volumeProgram=program;
      }catch(error){
        resources.splice(start).reverse().forEach(cleanup=>cleanup());
        throw error;
      }
    }
    const quad=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,quad);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);resources.push(()=>gl.deleteBuffer(quad));
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
    const textures=new Set();
    function texture(width,height,data=null,depth=0,format=gl.RGBA32F){
      const t=gl.createTexture(),target=depth?gl.TEXTURE_2D_ARRAY:gl.TEXTURE_2D,linear=floatLinear||format===gl.RGBA16F?gl.LINEAR:gl.NEAREST;
      gl.bindTexture(target,t);gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,linear);gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,linear);
      gl.texParameteri(target,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(target,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      if(!depth)gl.texImage2D(target,0,format,width,height,0,gl.RGBA,gl.FLOAT,data);
      else if(data)gl.texImage3D(target,0,format,width,height,depth,0,gl.RGBA,gl.FLOAT,data);
      else gl.texStorage3D(target,1,format,width,height,depth);
      textures.add(t);metrics.registeredTextures=textures.size;return t;
    }
    const diskCount=2048,diskTexture=texture(diskCount,1),spectrumTexture=texture(768,1),besselTexture=texture(384,1,P.besselTable());
    const thetaData=new Float32Array(512*4);
    for(let i=0;i<512;i++){const angle=i/511;let lo=0,hi=1;for(let j=0;j<40;j++){const t=(lo+hi)/2;if(t+.7/(2*Math.PI)*Math.sin(2*Math.PI*t)>angle)hi=t;else lo=t;}thetaData[i*4]=(lo+hi)/2;}
    const thetaTexture=texture(512,1,thetaData);
    let disposed=false,target=null,profile=null,profileKey="",geometryKey="",lastTime=-1,refined=false,refinementDue=false,timer=0,lastWall=null,lastInteractive=false,lastActive=false,renderVersion=0;
    let cachedModel=null,modelKey="",cachedCamera=null,cameraKey="",driftStep=1e-4;
    const fluidData=globalThis.BlackHoleRendererData.create({
      gl,state,metrics,verification,texture,textures,onNeedsFrame,onStatus,onDatasetReady,onDataProgress,
      isDisposed:()=>disposed,prepareVolume(){if(!volumeProgram)prepareVolumeProgram();},
      invalidate:{geometry(){geometryKey="";},profile(){profileKey="";},band(){band=null;},history(){taaValid=false;}}
    });
    const jobs=globalThis.BlackHoleRendererBudget.create({
      gl,gpuTimer,state,metrics,verification,onNeedsFrame,isDisposed:()=>disposed,
      getTarget:()=>target,getVersion:()=>renderVersion,hasSimulation:()=>Boolean(fluidData.simulation)
    }),STOKES_BAND=globalThis.BlackHoleRendererBudget.STOKES_BAND;
    const profileCache=new Map(),spectrumCache=new Map();
    let glowLevels=[],accumulationTargets=[],accumulationIndex=0,displayKey="",glowKey="",progressiveKey="",progressiveSamples=0;
    let skyTargets={},skyKey="",skyDeferred=false,skyLit=false,traceJitter=[0,0],skyNoiseTexture=null,traceYaw=0,skyTurn=0;
    let skyCameraExtent,skyKillingEnergy,visibleSkySpectrum,contextBasis,traceLens;
    let refineTarget=null,refineValid=false,taaTargets=[],taaIndex=0,taaValid=false,taaFrame=0;
    let band=null,bandFence=null,bandSubmitted=0,traceGain=1;
    // Scientific oracles keep their deterministic center ray unless they opt
    // into the separate display-sampling checks. Four symmetric rays have zero
    // mean camera offset; no moving observation event is accumulated.
    const progressiveEnabled=verification.forceProgressive===true||Object.keys(verification).length===0;
    const progressiveLimit=verification.progressiveSamples===1?1:STATIC_JITTER.length;
    // Edge refinement, temporal resolve and display dithering are presentation
    // layers over the same rays. Oracle renderers that pass verification options
    // keep the plain single-ray image unless a check opts in explicitly.
    const enhanced=verification.displayEnhancements===true||Object.keys(verification).length===0;
    // Oracle renderers keep the sky inside the ray integral, so their radiance
    // readback stays the complete single-ray result unless a check opts in.
    const deferSky=verification.deferSky===true||Object.keys(verification).length===0;
    const volumeBackpressure=Object.keys(verification).length===0||verification.volumeBackpressure===true;
    Object.assign(metrics,{refineBuilds:0,liveRefineBuilds:0,refineWidth:0,refineHeight:0,taaFrames:0,composites:0,glowBuilds:0,diagnosticReadbacks:0,progressiveSamples:0,progressiveTarget:1,progressiveRaySamples:0,skyBuilds:0,skyDeferred:false,skyLit:false,skyTurn:0,turnReuses:0,budgetLevel:0,budgetTimingSource:"pending",framesInFlight:0});
    metrics.timingSource=gpuTimer?"gpu-query-pending":"cpu-submission";metrics.traceTimingSource=metrics.timingSource;metrics.compositeTimingSource=metrics.timingSource;metrics.endToEndTimingSource="cpu-submission";metrics.timingSamples=[];metrics.renderVersion=0;metrics.diagnosticPending=false;metrics.modelBuilds=0;metrics.profileBuilds=0;metrics.observerBuilds=0;metrics.spectrumBuilds=0;
    // The optional verification argument is local to a test renderer. Product
    // configuration never gains accuracy, camera, emissivity or oracle switches.
    const verificationKey=JSON.stringify(verification);
    function boundedCache(cache,key,value){cache.delete(key);cache.set(key,value);if(cache.size>8)cache.delete(cache.keys().next().value);return value;}
    function sceneModel(){
      const key=[state.scene,state.model,state.spin,state.charge,verificationKey].join(":");
      if(key!==modelKey){
        modelKey=key;cachedModel=A.model(state);metrics.modelBuilds++;
        if(Number.isFinite(verification.outerRadius))cachedModel={...cachedModel,outer:verification.outerRadius,computationalRadius:verification.outerRadius,skyRadius:Math.max(cachedModel.skyRadius,verification.outerRadius*A.domain.skyFactor)};
        if(Number.isFinite(verification.observerDistance))cachedModel={...cachedModel,initialObserverDistance:verification.observerDistance};
        if(Number.isFinite(verification.skyRadius))cachedModel={...cachedModel,skyRadius:verification.skyRadius};
      }return cachedModel;
    }
    function opticalBackdrop(){return state.band==="radio"||state.band==="xray";}
    function showGalaxy(){
      return verification.skyEnabled!==false&&state.galaxy!==false&&state.display!=="accuracy"&&state.display!=="circular";
    }
    function defersSky(m){
      if(!deferSky)return false;
      // The optical backdrop is separate from the actual instrument band.
      // Circular polarization and diagnostic maps keep their own legends.
      if(opticalBackdrop())return state.display==="intensity"||state.display==="linear";
      return state.display==="intensity"&&((m.flow==="thermal"&&!verification.forceFullThermal)||m.flow==="vacuum");
    }
    function observer(m,yaw=(state.yaw||0)+(state.drift||0)){
      const key=[modelKey,state.tilt,state.viewZoom??state.zoom,state.flightRadius,state.flightLens,state.flightStartRadius,state.observer,state.look,yaw].join(":");
      if(key!==cameraKey){cameraKey=key;cachedCamera=A.camera({...state,yaw,drift:0},m);metrics.observerBuilds++;}return cachedCamera;
    }
    function upload(t,width,data){gl.bindTexture(gl.TEXTURE_2D,t);gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,width,1,gl.RGBA,gl.FLOAT,data);}
    function sampler(p,name,unit,t,array=false){if(p.u[name]===undefined)return;gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(array?gl.TEXTURE_2D_ARRAY:gl.TEXTURE_2D,t);gl.uniform1i(p.u[name],unit);}
    function deleteTarget(buffer){
      if(!buffer)return;
      // Rebuilding a render target also unregisters its textures, avoiding stale
      // entries and duplicate deletion when quality or output size changes.
      buffer.images.forEach(t=>{gl.deleteTexture(t);textures.delete(t);});gl.deleteFramebuffer(buffer.fbo);metrics.registeredTextures=textures.size;
    }
    function discardTarget(){
      deleteTarget(target);target=null;accumulationTargets.forEach(deleteTarget);accumulationTargets=[];progressiveSamples=0;progressiveKey="";
      deleteTarget(refineTarget);refineTarget=null;refineValid=false;taaTargets.forEach(deleteTarget);taaTargets=[];taaValid=false;skyKey="";
    }
    // slots names the colour attachment of each image; outputs without an
    // image are routed to NONE and cost no memory or bandwidth.
    function createTarget(width,height,count,format=gl.RGBA32F,slots=Array.from({length:count},(_,i)=>i)){
      const fbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);
      const images=slots.map(slot=>{const t=texture(width,height,null,0,format);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0+slot,gl.TEXTURE_2D,t,0);return t;});
      gl.drawBuffers(Array.from({length:Math.max(...slots)+1},(_,i)=>slots.includes(i)?gl.COLOR_ATTACHMENT0+i:gl.NONE));
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE){deleteTarget({fbo,images});throw new Error("Physical render framebuffer incomplete");}
      return {fbo,images,width,height};
    }
    // The escape map is the fourth attachment only while the sky is deferred.
    function ensureTarget(width,height){
      const count=skyDeferred?4:3;
      if(target?.width===width&&target?.height===height&&target.images.length===count)return;discardTarget();target=createTarget(width,height,count);
    }
    function accumulateSample(){
      // The escape map is averaged with the same weights as the radiance. A mode
      // switch at unchanged size restarts sampling, so stale targets hold nothing.
      const count=skyDeferred?3:2;
      if(accumulationTargets.length&&accumulationTargets[0].images.length!==count){accumulationTargets.forEach(deleteTarget);accumulationTargets=[];}
      if(!accumulationTargets.length)accumulationTargets=[createTarget(target.width,target.height,count),createTarget(target.width,target.height,count)];
      const previous=accumulationTargets[accumulationIndex];accumulationIndex=1-accumulationIndex;const next=accumulationTargets[accumulationIndex],p=accumulateProgram;
      // Explicit ping-pong averaging does not require EXT_float_blend and never
      // samples a texture attached to the framebuffer currently being written.
      gl.bindFramebuffer(gl.FRAMEBUFFER,next.fbo);gl.viewport(0,0,target.width,target.height);gl.useProgram(p.p);
      sampler(p,"uImage",0,target.images[0]);sampler(p,"uStokes",1,target.images[1]);sampler(p,"uPreviousImage",2,previous.images[0]);sampler(p,"uPreviousStokes",3,previous.images[1]);sampler(p,"uSky",4,skyDeferred?target.images[3]:diskTexture);sampler(p,"uPreviousSky",5,skyDeferred?previous.images[2]:diskTexture);gl.uniform1i(p.u.uHasSky,skyDeferred?1:0);
      gl.uniform1f(p.u.uWeight,1/(progressiveSamples+1));gl.drawArrays(gl.TRIANGLES,0,6);
    }
    function accumulated(){return progressiveSamples>0&&metrics.progressiveTarget>1;}
    function baseImages(){return accumulated()?accumulationTargets[accumulationIndex].images:target.images;}
    function displayImages(){
      const base=baseImages();
      if(refineValid&&refineTarget)return [refineTarget.images[0],base[1],base[2]];
      if(taaValid&&taaTargets.length)return [taaTargets[taaIndex].images[0],base[1],base[2]];
      return base;
    }
    // The refinement target only needs radiance; the shader's other two outputs
    // are routed to NONE so the finer grid costs a single RGBA32F attachment.
    // A deferred sky adds the escape map at the kernel's fourth output.
    function ensureRefineTarget(width,height){
      const count=skyDeferred?2:1;
      if(refineTarget?.width===width&&refineTarget?.height===height&&refineTarget.images.length===count)return refineTarget;
      deleteTarget(refineTarget);refineTarget=null;refineTarget=createTarget(width,height,count,gl.RGBA32F,skyDeferred?[0,3]:[0]);return refineTarget;
    }
    function skyMapImage(){
      if(refineValid&&refineTarget?.images.length===2)return refineTarget.images[1];
      return accumulated()&&accumulationTargets[accumulationIndex]?.images.length===3?accumulationTargets[accumulationIndex].images[2]:target.images[3];
    }
    // Cube faces in GL order (+X,-X,+Y,-Y,+Z,-Z): columns map the face
    // coordinates (s,t,1) to a direction, matching the cube map lookup rule.
    const CUBE_FACES=[[0,0,-1,0,-1,0,1,0,0],[0,0,1,0,-1,0,-1,0,0],[1,0,0,0,0,1,0,1,0],[1,0,0,0,0,-1,0,-1,0],[1,0,0,0,-1,0,0,0,1],[-1,0,0,0,-1,0,0,0,-1]];
    function bakeSkyNoise(){
      // fbm's finest octave spans about 70 cycles per radian; 512 texels per
      // face resolves it. Half float keeps the [0,1] noise to 11 bits (6 MB).
      const size=512,t=gl.createTexture();gl.bindTexture(gl.TEXTURE_CUBE_MAP,t);gl.texStorage2D(gl.TEXTURE_CUBE_MAP,1,gl.RG16F,size,size);
      for(const parameter of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T,gl.TEXTURE_WRAP_R])gl.texParameteri(gl.TEXTURE_CUBE_MAP,parameter,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      const fbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);gl.drawBuffers([gl.COLOR_ATTACHMENT0]);gl.viewport(0,0,size,size);gl.useProgram(skyBakeProgram.p);
      CUBE_FACES.forEach((face,i)=>{gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_CUBE_MAP_POSITIVE_X+i,t,0);gl.uniformMatrix3fv(skyBakeProgram.u.uFace,false,face);gl.drawArrays(gl.TRIANGLES,0,6);});
      gl.deleteFramebuffer(fbo);resources.push(()=>gl.deleteTexture(t));return t;
    }
    // A distant critical-cone approximation in the trace's lens units.
    // Perspective, aberration and the spin offset apply equally to the
    // vacuum sky and to the disk; close views use the integrated rays.
    function projectedShadow(model){
      const spin=model.spin*Math.cos(state.tilt*Math.PI/180);
      const speed=Math.sqrt(2/metrics.observerDistance);
      const radius=Math.sqrt(27)*(1-model.charge**2/6)*Math.sqrt(1-speed*speed);
      return {radius:radius/(state.observer==="infall"?1+speed:1),offset:.125*spin,aspect:1-.055*spin*spin};
    }
    // Disk light plus the star field. Settled frames evaluate it once per output
    // pixel; interactive frames cap it at one megapixel so the sky pass cannot
    // take the ray budget during a drag. The escape map itself stays RGBA32F
    // because a direction needs more than eleven bits to place a star.
    function renderSky(size,quality){
      const kind=quality?"quality":"interactive",key=[renderVersion,refineValid,kind,skyTurn,size.width,size.height].join(":");if(key===skyKey)return skyTargets[kind].images[0];
      const fit=quality?1:Math.min(1,Math.sqrt(1e6/(size.width*size.height))),width=Math.max(1,Math.floor(size.width*fit)),height=Math.max(1,Math.floor(size.height*fit));
      let sky=skyTargets[kind];if(sky?.width!==width||sky?.height!==height){deleteTarget(sky);sky=skyTargets[kind]=createTarget(width,height,1,gl.RGBA16F);}
      skyNoiseTexture??=bakeSkyNoise();
      const p=skyProgram,started=performance.now();gl.bindFramebuffer(gl.FRAMEBUFFER,sky.fbo);gl.viewport(0,0,width,height);gl.useProgram(p.p);
      const model=sceneModel(),distance=metrics.observerDistance;
      const vacuum=enhanced&&model.flow==="vacuum"&&state.band==="visible"&&state.display==="intensity"&&distance>22;
      if(vacuum){
        const shadow=projectedShadow(model);
        gl.uniform4f(p.u.uLens,Math.min(1,(distance-22)/22),distance/shadow.radius,shadow.offset,shadow.aspect);
        gl.uniform1f(p.u.uLensPixel,size.width/(width*traceLens*shadow.radius));
      }else gl.uniform4f(p.u.uLens,0,0,0,1);
      // Creating the LUT binds the active 2D unit, so allocate it before
      // assigning the foreground and status samplers on the first band change.
      if(opticalBackdrop())visibleSkySpectrum??=texture(768,1,A.spectralTable("visible",6500).data);
      gl.uniform1i(p.u.uOuterContext,contextBasis?1:0);
      if(contextBasis)gl.uniformMatrix3fv(p.u.uContextBasis,false,contextBasis);
      sampler(p,"uStatus",4,target.images[2]);sampler(p,"uForeground",5,displayImages()[0]);
      sampler(p,"uSkyMap",1,skyMapImage());sampler(p,"uSpectrum",2,opticalBackdrop()?visibleSkySpectrum:spectrumTexture);
      gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_CUBE_MAP,skyNoiseTexture);gl.uniform1i(p.u.uSkyNoise,3);
      // Refined maps are traced on pixel centres. A single trace carries its own
      // jitter; an accumulated map carries the mean of the static pattern.
      let offset=traceJitter;
      if(accumulated()){offset=[0,0];for(let i=0;i<progressiveSamples;i++){offset[0]+=STATIC_JITTER[i][0]/progressiveSamples;offset[1]+=STATIC_JITTER[i][1]/progressiveSamples;}}
      gl.uniform2fv(p.u.uCameraExtent,skyCameraExtent);gl.uniform4fv(p.u.uKillingEnergy,skyKillingEnergy);
      if(p.u.uStarScale!=null)gl.uniform1f(p.u.uStarScale,sceneModel().starScale??.32);
      gl.uniform2f(p.u.uOffset,refineValid?0:offset[0]/target.width,refineValid?0:offset[1]/target.height);gl.uniform2f(p.u.uTurn,Math.cos(skyTurn),Math.sin(skyTurn));gl.uniform1f(p.u.uFootprint,verification.starFootprint===false?0:1);
      const query=jobs.startTiming();gl.drawArrays(gl.TRIANGLES,0,6);jobs.finishTiming(query,"sky",performance.now()-started);skyKey=key;metrics.skyBuilds++;metrics.skyWidth=width;metrics.skyHeight=height;return sky.images[0];
    }
    // Eight balanced strata cover both axes without a biased mean offset.
    const phases=[[1,-3],[-1,3],[5,1],[-3,-5],[-5,5],[-7,-1],[3,7],[7,-7]].map(pair=>pair.map(v=>v/16));
    function resolveTemporal(size,sameView){
      // Cap the two half-float targets at about 20 MB total. Native output
      // size is an upper bound, including small screens and fractional DPR.
      const scale=Math.min(3,size.width/target.width,size.height/target.height,Math.sqrt(1250000/metrics.raySamples));
      const width=Math.round(target.width*scale),height=Math.round(target.height*scale);
      if(taaTargets[0]?.width!==width||taaTargets[0]?.height!==height){
        taaTargets.forEach(deleteTarget);
        taaTargets=[createTarget(width,height,1,gl.RGBA16F),createTarget(width,height,1,gl.RGBA16F)];
        taaValid=false;
      }
      const previous=taaTargets[taaIndex],p=resolveProgram;taaIndex=1-taaIndex;const next=taaTargets[taaIndex];
      gl.bindFramebuffer(gl.FRAMEBUFFER,next.fbo);gl.viewport(0,0,width,height);gl.useProgram(p.p);
      sampler(p,"uCurrent",0,target.images[0]);sampler(p,"uHistory",1,previous.images[0]);
      const reuse=taaValid&&sameView;
      gl.uniform1i(p.u.uHasHistory,reuse?1:0);gl.uniform2fv(p.u.uOffset,traceJitter);
      gl.drawArrays(gl.TRIANGLES,0,6);taaValid=true;metrics.taaFrames++;metrics.taaWidth=width;metrics.taaHeight=height;
      return reuse?previous.images[0]:null;
    }
    function refineEdges(size,quality){
      // Trace finer than the coarse grid only where an edge needs it. If the coarse
      // grid already nears the output resolution there is nothing to gain.
      const model=sceneModel(),scale=Math.min(model.diskTemperature?3:2,size.width/target.width);
      if(scale<1.2){refineValid=false;return;}
      const cap=model.flow==="grmhd3d"?128000:4.2e6;
      const area=target.width*target.height*scale*scale,limit=scale*Math.min(1,Math.sqrt(cap/area));
      const fine={width:Math.round(target.width*limit),height:Math.round(target.height*limit)};
      if(!render(size,quality,target,[0,0],fine))return;
      refineValid=true;displayKey="";glowKey="";skyKey="";
    }
    // Halo profile: weight of each pyramid level, finest first. Level k has
    // texels of 2^(k+1) lines at 1080p. The total, .144, matches the energy of
    // the former two-ring kernel (.104 + .04).
    const GLOW_WEIGHTS=[.012,.024,.034,.03,.022,.013,.009];
    function updateGlow(size,image,stars){
      const key=[renderVersion,skyTurn,stars?metrics.skyBuilds:0,size.width,size.height].join(":");if(key===glowKey)return;
      // The base is 540 lines tall at any output above that, so level texels
      // stay a fixed fraction of the frame height.
      const levels=[];let height=Math.max(8,Math.min(size.height,540)),width=Math.max(8,Math.round(height*size.width/size.height));
      for(let k=0;k<GLOW_WEIGHTS.length&&Math.min(width,height)>=4;k++){levels.push([width,height]);width=Math.max(1,Math.ceil(width/2));height=Math.max(1,Math.ceil(height/2));}
      if(glowLevels.length!==levels.length||glowLevels.some((level,k)=>level.down.width!==levels[k][0]||level.down.height!==levels[k][1])){
        glowLevels.forEach(level=>{deleteTarget(level.down);deleteTarget(level.up);});
        glowLevels=levels.map(([w,h])=>({down:createTarget(w,h,1,gl.RGBA16F),up:createTarget(w,h,1,gl.RGBA16F)}));
      }
      const started=performance.now(),query=jobs.startTiming(),pass=(target,program)=>{gl.bindFramebuffer(gl.FRAMEBUFFER,target.fbo);gl.viewport(0,0,target.width,target.height);gl.useProgram(program.p);};
      pass(glowLevels[0].down,glowPrefilterProgram);sampler(glowPrefilterProgram,"uImage",0,image);
      if(stars)sampler(glowPrefilterProgram,"uStars",1,stars);else gl.uniform1i(glowPrefilterProgram.u.uStars,0);
      gl.uniform1i(glowPrefilterProgram.u.uAddStars,stars?1:0);gl.uniform2f(glowPrefilterProgram.u.uLevel,glowLevels[0].down.width,glowLevels[0].down.height);gl.drawArrays(gl.TRIANGLES,0,6);
      for(let k=1;k<glowLevels.length;k++){const from=glowLevels[k-1].down;pass(glowLevels[k].down,glowDownProgram);sampler(glowDownProgram,"uImage",0,from.images[0]);gl.uniform2f(glowDownProgram.u.uTexel,1/from.width,1/from.height);gl.drawArrays(gl.TRIANGLES,0,6);}
      for(let k=glowLevels.length-1;k>=0;k--){
        const level=glowLevels[k],coarser=glowLevels[k+1]?.up;pass(level.up,glowUpProgram);
        sampler(glowUpProgram,"uImage",0,level.down.images[0]);sampler(glowUpProgram,"uCoarser",1,(coarser||level.down).images[0]);
        gl.uniform1i(glowUpProgram.u.uHasCoarser,coarser?1:0);gl.uniform1f(glowUpProgram.u.uWeight,GLOW_WEIGHTS[k]);gl.uniform2f(glowUpProgram.u.uTexel,coarser?1/coarser.width:0,coarser?1/coarser.height:0);gl.drawArrays(gl.TRIANGLES,0,6);
      }
      jobs.finishTiming(query,"glow",performance.now()-started);glowKey=key;metrics.glowBuilds++;metrics.glowLevels=glowLevels.length;
    }
    function glowImage(){return glowLevels[0].up.images[0];}
    function updateProfile(m){
      const key=[state.scene,m.spin,m.charge,m.outer,state.band,verification.spectrumReferenceTemperature].join(":");if(key===profileKey)return;profileKey=key;
      const sourceInner=m.flow==="grmhd3d"?fluidData.simulation?.metadata.innerRadius:null,diskKey=[state.scene,m.spin,m.charge,m.outer,m.massRate,sourceInner].join(":");let disk=profileCache.get(diskKey);
      if(!disk){disk=m.flow==="vacuum"||m.flow==="grmhd3d"?{data:new Float32Array(diskCount*4),count:diskCount,constants:R.inflowConstants(m.spin,m.charge),inner:sourceInner??m.horizon*1.0001,outer:m.outer,peakTemperature:25000}:A.diskProfile(m,diskCount);boundedCache(profileCache,diskKey,disk);metrics.profileBuilds++;}
      upload(diskTexture,diskCount,disk.data);
      const temperature=verification.spectrumReferenceTemperature??(m.recorded?1e11:disk.peakTemperature),spectrumKey=[state.band,temperature].join(":");let spectrum=spectrumCache.get(spectrumKey);
      if(!spectrum){spectrum=A.spectralTable(state.band,temperature);boundedCache(spectrumCache,spectrumKey,spectrum);metrics.spectrumBuilds++;}
      upload(spectrumTexture,768,spectrum.data);profile={...disk,reference:spectrum.reference*(m.recorded?1e3*.02:1)};
      if(m.recorded)fluidData.requestSimulation(m);
    }
    // A fresh trace launches at the current yaw. Progressive samples and edge
    // refinement extend that same image, so they reuse its launch yaw even when
    // the view has turned since (see draw()).
    function render(size,quality,grid,jitter=[0,0],refine=null,continuing=false){
      if(!refine&&!continuing)traceYaw=(state.yaw||0)+(state.drift||0);
      const started=performance.now(),m=sceneModel(),camera=observer(m,traceYaw);updateProfile(m);
      if(m.flow==="grmhd"&&fluidData.loading)return false;
      const scalar=m.flow==="thermal"&&state.display==="intensity"&&!verification.forceFullThermal;
      const full=m.flow==="grmhd3d"&&fluidData.simulation?volumeProgram:traceProgram;
      const p=scalar?scalarProgram:full,u=p.u;
      // Only a deferred sky allocates the extra escape-map attachment.
      if(!refine){skyDeferred=defersSky(m);metrics.skyDeferred=skyDeferred;}
      const {width,height}=grid;
      if(!refine)ensureTarget(width,height);
      const outWidth=refine?refine.width:width,outHeight=refine?refine.height:height;
      const output=refine?.liveTarget??(refine?ensureRefineTarget(outWidth,outHeight):target);
      gl.bindFramebuffer(gl.FRAMEBUFFER,output.fbo);gl.viewport(0,0,outWidth,outHeight);gl.useProgram(p.p);
      gl.uniform3fv(u.uOrigin,camera.position);gl.uniform4fv(u.uObserver,camera.u);gl.uniform4fv(u.uRight,camera.basis[0]);gl.uniform4fv(u.uUp,camera.basis[1]);gl.uniform4fv(u.uForward,camera.basis[2]);
      const lens=(Number.isFinite(state.flightLens)?Math.min(size.width,size.height)*.028*state.flightLens/camera.r:size.scale)*(camera.framingScale??1);
      traceLens=lens;
      if(skyDeferred&&!refine&&!continuing){
        // The time covector on the three screen axes and the past-pointing
        // observer determines every pixel's p_t. An axial turn preserves it.
        skyKillingEnergy=[...camera.basis.map(axis=>R.lower(axis,camera.g)[3]),-R.lower(camera.u,camera.g)[3]];
        skyCameraExtent=[size.width/(lens*camera.r),size.height/(lens*camera.r)];
        // Use the same 80 r_g reference framing as the thin-disk camera.
        const scales=[size.width/(80*lens),size.height/(80*lens),1];
        contextBasis=m.flow==="thermal"&&!m.diskOuterRadius&&camera.r>=80
          ?camera.basis.flatMap((axis,i)=>axis.slice(0,3).map(x=>x*scales[i]))
          :null;
      }
      // One output pixel spans 1/(lens*r) radians of view, so this converts the
      // drift's screen-space tolerance into an azimuth quantum. A fixed angle
      // instead would lurch by a large fraction of the viewport at wide framing.
      driftStep=DRIFT_RETRACE_PIXELS*(size.dpr||1)/(lens*Math.max(1e-6,camera.r));
      gl.uniform2f(u.uExtent,size.width/lens,size.height/lens);gl.uniform2f(u.uConstants,profile.constants.energy,profile.constants.angularMomentum);
      gl.uniform2f(u.uJitter,jitter[0]/width,jitter[1]/height);
      // The observation event's KS time shifts the retarded fluid time.  The
      // renderer never extrapolates beyond the newest complete solver snapshot.
      const observationTime=A.observationTime(state,m,camera),availableTime=metrics.latestSimulationTime??metrics.historyEndTime,simulationTime=m.recorded?Math.min(observationTime,availableTime):observationTime,rhoUnit=fluidData.simulation?m.massRate/(fluidData.simulation.metadata.accretionRateCode*m.rg*m.rg*A.constants.c)*.001:0;
      const sourceOuter=m.flow==="grmhd3d"&&fluidData.simulation?fluidData.simulation.metadata.outerRadius:m.outer;
      const values={uDistance:camera.r,uSpin:m.spin,uCharge:m.charge,uHorizon:m.horizon,uIsco:m.isco,uInner:profile.inner,uOuter:sourceOuter,uTime:simulationTime,uRg:m.rg*100,uDensityUnit:rhoUnit,uSpectrumReference:profile.reference,uTolerance:verification.tolerance??(quality?4e-5:1.5e-4),uChart:camera.chart,uRadialSpeed:profile.constants.radialSpeed,uElectronRatio:m.electronRatio||40,uMediumStep:verification.mediumStep??(quality?.45:1),uDiskCount:diskCount,uDiskSplit:profile.iscoIndex??0,uSkyRadius:m.skyRadius??150,uEmissionScale:verification.emissionEnabled===false?0:1,uFarStep:verification.farStep??.22,uInitialStep:verification.initialStep??(m.flow==="thermal"&&camera.r>m.outer?Math.max(.8,.1*(camera.r-m.outer)):.8)};
      for(const [name,value] of Object.entries(values))if(u[name]!=null)gl.uniform1f(u[name],value);
      gl.uniform1i(u.uFlow,m.flow==="vacuum"?0:m.recorded?(fluidData.simulation?2:0):1);
      gl.uniform1i(u.uBand,["visible","xray","radio","bolometric"].indexOf(state.band));if(u.uPolarization!=null)gl.uniform1i(u.uPolarization,m.recorded||state.display!=="intensity"?1:0);
      const planar=m.flow==="grmhd3d"&&m.spin===0&&m.charge===0&&!verification.forceTransportODE;
      gl.uniform1i(u.uPlaneTransport,planar?1:0);metrics.screenTransport=planar?"schwarzschild-plane":"connection-ode";
      // Grazing rays through the cold disk and the tightly framed native
      // volume may need many small steps near the critical curve. Keep the
      // same tolerance, early termination and diagnostic status.
      const normalSteps=quality?2048:1200;
      const raySteps=m.diskTemperature||m.flow==="grmhd3d"||(m.orbit&&camera.r<m.horizon)?4096:normalSteps;
      const maxSteps=Math.min(4096,verification.maxSteps??raySteps);
      gl.uniform1i(u.uMaxSteps,maxSteps);gl.uniform1i(u.uHotspot,state.scene==="hotspot"?1:0);gl.uniform1i(u.uSkyEnabled,skyDeferred||showGalaxy()?1:0);
      if(u.uStarScale!=null)gl.uniform1f(u.uStarScale,m.starScale??.32);
      const structured=m.diskStructure&&(!m.diskTemperature||metrics.turbulenceStatus==="ready");
      gl.uniform1i(u.uDiskStructure,structured?1:0);gl.uniform1i(u.uResidualDisk,m.diskTemperature?1:0);
      gl.activeTexture(gl.TEXTURE10);gl.bindTexture(gl.TEXTURE_3D,fluidData.turbulenceTexture);gl.uniform1i(u.uTurbulence,10);
      const metadata=fluidData.simulation?.metadata;
      gl.uniform1i(u.uAzimuthalCount,metadata?.resolution[2]??1);gl.uniform1f(u.uRadialCount,metadata?.resolution[0]??64);gl.uniform1f(u.uPolarCount,metadata?.resolution[1]??64);
      gl.uniform1f(u.uPolarMinimum,metadata?.polarMinimum??0);gl.uniform1f(u.uPolarSpan,metadata?((metadata.polarMaximum??Math.PI)-(metadata.polarMinimum??0)):Math.PI);gl.uniform1f(u.uPhiMinimum,metadata?.phiMinimum??0);
      gl.uniform1f(u.uSigmaMax,P.sigmaMax[m.flow]??1);
      gl.uniform1f(u.uGasGamma,metadata?.adiabaticIndex??5/3);gl.uniform1f(u.uAtmosMinimum,metadata?.densityFloor?.constant??0);gl.uniform1f(u.uAtmosCoefficient,metadata?.densityFloor?.coefficient??1e-7);gl.uniform1f(u.uAtmosPower,metadata?.densityFloor?.power??-1.5);
      if(u.uTimes!=null){const frames=fluidData.fluidFrameUniforms();if(metadata)gl.uniform2f(u.uGrid,metadata.radialStart,metadata.radialStep);else{frames.times[0]=0;frames.layers[0]=0;gl.uniform2f(u.uGrid,0,1);}gl.uniform1fv(u.uTimes,frames.times);if(u.uLayers)gl.uniform1iv(u.uLayers,frames.layers);gl.uniform1i(u.uFrameCount,frames.count);}
      sampler(p,"uDisk",0,diskTexture);sampler(p,"uSpectrum",1,spectrumTexture);sampler(p,"uBessel",2,besselTexture);sampler(p,"uTheta",3,thetaTexture);["uFluid","uVelocity","uMagnetic"].forEach((name,i)=>sampler(p,name,4+i,fluidData.fluidTextures[i],true));
      // 0 writes the science buffers, 1 builds the settled image, and 2
      // overwrites only the capture strip of the current temporal target.
      const refinementMode=refine?.liveTarget?2:Number(Boolean(refine));
      if(u.uRefine!=null)gl.uniform1i(u.uRefine,refinementMode);if(u.uDeferSky!=null)gl.uniform1i(u.uDeferSky,skyDeferred?1:0);
      sampler(p,"uCoarseSky",9,refine&&skyDeferred?skyMapImage():diskTexture);
      // WebGL checks active samplers even when uRefine disables their branch.
      // Ordinary traces use a lookup texture so a previous refinement cannot
      // leave the coarse framebuffer sampling its own attachments.
      sampler(p,"uCoarseImage",7,refine?.history??(refine?baseImages()[0]:diskTexture));sampler(p,"uCoarseDiagnostic",8,refine?target.images[2]:diskTexture);
      if(refine){
        gl.uniform1f(u.uRimPhase,refine.history?phases[taaFrame%phases.length][0]:0);
        gl.uniform2f(u.uFineTexel,1/outWidth,1/outHeight);
        gl.uniform1f(u.uEdgeFloor,.004/traceGain);
      }
      // At 12x the camera is within two horizon radii. Long paths through
      // dense plasma can still time out at 64k, even in a single scissor.
      const nearRadio=m.flow==="grmhd"&&camera.r<2*m.horizon;
      const limit=refine?128000:STOKES_BAND/(nearRadio?4:1);
      if(quality&&p===traceProgram&&volumeBackpressure&&outWidth*outHeight>limit){
        if(!drawBand(outWidth,outHeight,limit,refine?progressiveKey:grid.key))return false;
        if(!refine)renderVersion++;
      }else if(refine){
        drawRays(p,outWidth,outHeight,maxSteps);
      }else{
        const query=jobs.startTiming();
        drawRays(p,outWidth,outHeight,maxSteps);
        renderVersion++;
        jobs.finishTiming(query,"trace",performance.now()-started);
      }
      if(refine){
        if(refine.liveTarget)metrics.liveRefineBuilds++;
        else{metrics.refineBuilds++;metrics.refineWidth=outWidth;metrics.refineHeight=outHeight;}
        return true;
      }
      // Freeze the gain with the completed observation. An advancing clock
      // must not brighten an earlier frame while its replacement is queued.
      traceGain=m.flow==="grmhd"&&state.display==="intensity"&&fluidData.simulation?.exposure
        ?P.radioGain(fluidData.simulation.exposure,state.scene,state.tilt,observationTime)
        :A.scenes[state.scene].displayGain??1;
      metrics.renderVersion=renderVersion;metrics.diagnosticCurrent=false;refineValid=false;
      metrics.geodesicBuilds++;metrics.traceWidth=width;metrics.traceHeight=height;metrics.raySamples=width*height;metrics.traceQuality=quality?"refined":"interactive";metrics.transferMode=scalar?"scalar-intensity":"full-stokes";metrics.geodesicStepper=verification.forceUnseededBS?"bs32-unseeded":"bs32-fsal";
      metrics.observerDistance=camera.r;metrics.initialObserverDistance=m.initialObserverDistance??80;metrics.computationalRadius=m.outer;metrics.skyRadius=m.skyRadius??150;metrics.observerKind=state.observer;metrics.horizonFade=0;metrics.fluid=m.flow;metrics.observationTime=m.recorded?observationTime:null;metrics.simulationTime=m.recorded?simulationTime:null;metrics.waitingForData=m.recorded&&observationTime>availableTime+1e-6;metrics.movieEnded=m.recorded&&["unavailable","failed","finite-3d"].includes(metrics.continuationStatus)&&observationTime>=availableTime;metrics.cameraProperTime=camera.properTime;
      // Production readback is PBO/fence based; tests use readback() below to
      // obtain all channels synchronously and update exact status counts.
      jobs.requestDiagnostic();
      return true;
    }
    // Long full-Stokes fragments can time out on Metal. Keep the viewport
    // fixed so every pixel has exactly the same ray as in a single draw.
    // Wait even for the last band before publishing or starting the edge pass.
    function drawBand(width,height,limit,key){
      const count=Math.ceil(width*height/limit);
      band??={key,index:0};
      if(band.index===count){band=null;return true;}
      const y=Math.floor(height*band.index/count);
      band.index++;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0,y,width,Math.floor(height*band.index/count)-y);
      gl.drawArrays(gl.TRIANGLES,0,6);
      gl.disable(gl.SCISSOR_TEST);
      fenceBand();onNeedsFrame();
      return false;
    }
    function fenceBand(){
      bandFence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);gl.flush();
      bandSubmitted=performance.now();
    }
    function drawRays(p,width,height,maxSteps){
      if(p!==volumeProgram){
        gl.drawArrays(gl.TRIANGLES,0,6);
        return;
      }
      // On Metal, a tile full of long 3D fragment integrations can time out
      // and retain the previous image. Run the same kernel once per vertex
      // in balanced batches, leaving only attachment writes to the fragment.
      const count=width*height,batch=Math.ceil(count/Math.ceil(count/VOLUME_BATCH));
      gl.uniform2i(p.u.uResolution,width,height);
      for(let first=0;first<count;first+=batch){
        const vertices=Math.min(batch,count-first);
        let read=0,offset=0;
        // Only intermediate passes capture state. Unbind the destination
        // before it becomes the next input. No CPU readback is needed.
        gl.enable(gl.RASTERIZER_DISCARD);
        for(;offset+VOLUME_STEPS<maxSteps;offset+=VOLUME_STEPS){
          gl.bindVertexArray(rayBuffers[read].vao);
          gl.uniform3i(p.u.uSegment,first,offset,offset+VOLUME_STEPS);
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER,0,rayBuffers[1-read].buffer);
          gl.beginTransformFeedback(gl.POINTS);
          gl.drawArrays(gl.POINTS,0,vertices);
          gl.endTransformFeedback();
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER,0,null);
          read=1-read;
          gl.flush();
        }
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindVertexArray(rayBuffers[read].vao);
        gl.uniform3i(p.u.uSegment,first,offset,maxSteps);
        gl.drawArrays(gl.POINTS,0,vertices);
        gl.flush();
      }
      gl.bindVertexArray(null);
    }
    function draw(size,seconds=0){
      if(disposed||document.hidden)return;
      if(bandFence){
        const status=gl.clientWaitSync(bandFence,0,0);
        if(status===gl.TIMEOUT_EXPIRED){
          // WebKit can keep returning TIMEOUT for the first fence after a
          // zoom. A later fence covers the same draw in command order. Never
          // advance on a timeout or submit the band a second time.
          if(performance.now()-bandSubmitted>1000){gl.deleteSync(bandFence);fenceBand();}
          onNeedsFrame();return;
        }
        gl.deleteSync(bandFence);bandFence=null;
        if(status===gl.WAIT_FAILED)band=null;
      }
      const currentModel=sceneModel();
      fluidData.updateVolumeLifetime(currentModel.flow);
      if(currentModel.diskTemperature&&metrics.turbulenceStatus==="idle")fluidData.requestTurbulence();
      // Retain the stricter one-frame bound for volume playback. Paused
      // sampling has its own finite schedule and never waits on this queue.
      const volume=Boolean(currentModel.flow==="grmhd3d"||currentModel.diskTemperature);
      const limitQueue=volumeBackpressure&&!state.paused;
      if(jobs.frames.length)jobs.finishFrames(performance.now());
      if(limitQueue&&jobs.frames.length>=(volume?1:2)){jobs.waitForFrame();return;}
      jobs.beginFrame();const started=performance.now(),duration=lastWall===null?0:started-lastWall;lastWall=started;
      if(currentModel.flow==="grmhd"&&fluidData.simulation&&fluidData.continuation){
        const solverActive=!state.paused&&!document.hidden;
        fluidData.continuation.setActive(solverActive);
        if(solverActive){const eventTime=350+state.time*8+observer(currentModel).coordinateTime;fluidData.continuation.advanceTo(eventTime+40);}
      } else fluidData.continuation?.setActive(false);
      // Idle drift advances the camera azimuth continuously, so the retrace gate
      // quantizes it to driftStep (about DRIFT_RETRACE_PIXELS output pixels) rather
      // than to a fixed angle. View changes coarser than that still retrace exactly.
      // A stationary axisymmetric scene (structureless thermal disk or vacuum)
      // is invariant under rotation about the spin axis: the observer, its
      // tetrad and every ray at yaw+d are the yaw rays rotated by d about z in
      // Kerr-Schild Cartesian coordinates. The image is unchanged except for
      // the sky, so a turn only rotates the deferred escape map in the composite
      // (quantized to one output pixel) instead of retracing.
      const evolving=currentModel.recorded||state.scene==="hotspot"||Boolean(currentModel.diskStructure);
      // Keep the escape map when the backdrop is hidden so toggling it can
      // reuse settled rays. Only an in-loop sky changes the transfer input.
      const separateSky=defersSky(currentModel);
      skyLit=separateSky&&showGalaxy();
      metrics.skyLit=skyLit;
      const turnable=!evolving&&separateSky,yaw=(state.yaw||0)+(state.drift||0);
      // Volume preset requests can share a tier, or even the same grid
      // across tiers on a small viewport. Key those by the final grid below.
      const density=currentModel.flow==="grmhd3d"?0:state.density;
      const azimuth=turnable?"turn":Math.round(yaw/Math.max(1e-9,driftStep)),key=[state.scene,state.model,state.spin,state.charge,state.tilt,state.viewZoom,state.flightRadius,state.flightLens,state.flightStartRadius,azimuth,state.band,state.observer,state.look,state.display,!separateSky&&showGalaxy(),density,size.width,size.height,size.scale].join(":");
      const changed=key!==geometryKey,active=Boolean(state.interacting||(evolving&&!state.paused));
      if(changed&&!band){refinementDue=Boolean(state.paused&&!state.interacting);clearTimeout(timer);if(!active&&!state.paused)timer=setTimeout(()=>{refinementDue=true;onNeedsFrame();},180);}
      // Settling a drag, pausing playback and switching the budget can change
      // required quality without changing camera geometry. Compare quality to
      // the quality actually rendered, never an anticipated refinement flag.
      if((lastInteractive&&!state.interacting)||(lastActive&&!active))refinementDue=true;
      lastInteractive=Boolean(state.interacting);lastActive=active;
      const useGlow=state.display==="intensity"||state.display==="linear";
      jobs.adaptBudget(currentModel,size,active,duration,started);
      let quality=Boolean(!state.interacting&&(state.paused||(!active&&refinementDue)));
      // A refined trace stays valid while the view only turns, so a yaw drag
      // keeps the settled disk instead of dropping to the interactive budget.
      const kept=!band&&turnable&&!changed&&Boolean(target)&&refined&&!quality;if(kept)quality=true;
      const temporal=enhanced&&!quality&&active&&state.display==="intensity"&&!verification.sampleJitter;
      const portrait=enhanced&&state.display==="intensity"&&state.band===currentModel.band;
      const diskStyle=portrait?diskStyles[state.scene]:undefined;
      const goal=progressiveEnabled&&quality&&state.paused&&!state.interacting&&state.display!=="accuracy"?progressiveLimit:1;
      const grid=jobs.traceGrid(currentModel,size,quality);
      const sampleKey=[key,quality,goal,evolving?state.time:0,grid.width,grid.height].join(":");
      // A partial write can also invalidate a previously cached view if
      // the camera moves away and back before that write has finished.
      grid.key=sampleKey;
      const interrupted=band&&band.key!==sampleKey;
      if(interrupted){band=null;geometryKey="";}
      const retrace=!kept&&(interrupted||changed||(evolving&&lastTime!==state.time)||quality!==refined||!target||sampleKey!==progressiveKey);
      if(retrace){
        progressiveSamples=0;metrics.progressiveRaySamples=0;
        const jitter=goal>1?STATIC_JITTER[0]:temporal?phases[taaFrame++%phases.length]:(verification.sampleJitter||[0,0]);
        if(!render(size,quality,grid,jitter))return;
        geometryKey=key;traceJitter=jitter;
        if(temporal){
          // Keep reconstruction and live edges separate in diagnostics.
          const begin=performance.now(),query=jobs.startTiming();
          const history=resolveTemporal(size,!changed);
          const liveTarget=taaTargets[taaIndex];
          // At full portrait strength the traced light still drives the gas
          // and bloom, but the narrow ridge comes from the analytic pixel
          // footprint. Keep the extra rays for direct views and the handoff.
          const analyticRim=diskStyle===diskStyles.afterglow&&metrics.observerDistance>=FULL_PORTRAIT_DISTANCE;
          if(currentModel.diskTemperature&&!analyticRim&&!verification.skipRefine&&liveTarget.width>target.width*1.2){
            render(size,false,grid,jitter,{width:liveTarget.width,height:liveTarget.height,liveTarget,history});
          }
          jobs.finishTiming(query,"reconstruction",performance.now()-begin);
        }else taaValid=false;
        progressiveKey=sampleKey;metrics.progressiveTarget=goal;
        if(goal>1)accumulateSample();progressiveSamples=1;
        lastTime=state.time;refined=quality;
      }else if(!kept&&goal>1&&progressiveSamples<goal){
        const jitter=STATIC_JITTER[progressiveSamples];
        if(!render(size,quality,grid,jitter,null,true))return;
        traceJitter=jitter;accumulateSample();progressiveSamples++;
      }
      metrics.progressiveSamples=progressiveSamples;metrics.progressiveRaySamples=progressiveSamples*metrics.raySamples;
      if(!kept&&goal>1&&progressiveSamples<goal)onNeedsFrame();
      const previousTurn=skyTurn,pixel=Math.max(1e-9,driftStep/DRIFT_RETRACE_PIXELS);skyTurn=turnable&&skyLit?Math.round((yaw-traceYaw)/pixel)*pixel:0;
      if(skyTurn!==previousTurn&&!retrace)metrics.turnReuses++;metrics.skyTurn=skyTurn;
      if(enhanced&&quality&&(goal===1||progressiveSamples===goal)&&!refineValid&&state.display==="intensity"&&!verification.skipRefine)refineEdges(size,quality);
      // Finish static sampling before reading diagnostics. Active playback reads
      // at a bounded cadence; its counters always retain the originating version.
      if(goal===1||progressiveSamples===goal)jobs.queueDiagnostic(quality);
      // A horizontal drag reuses the refined disk, but the moving star field
      // still has an interactive pixel budget. At release rebuild the sky and
      // its bloom even when the final azimuth matches the last drag event.
      const fullSizeSky=skyLit&&refined&&!state.interacting;
      const extended=currentModel.flow==="thermal"&&!currentModel.diskOuterRadius;
      const distance=metrics.observerDistance;
      const applyPortrait=diskStyle!==undefined&&(!currentModel.recorded||fluidData.simulation)&&!(currentModel.orbit&&observer(currentModel,traceYaw).look==="outward");
      // For extended disks the visible gap is narrower than the critical
      // curve. Cross over while the traced gap is still growing, over two
      // octaves of observer distance (384 -> 96 rg). Finite disks and the
      // orbiting camera keep their own close approaches.
      let fade=(distance-22)/(FULL_PORTRAIT_DISTANCE-22);
      if(extended)fade=Math.log2(distance/96)/2;
      else if(currentModel.orbit)fade=(distance/currentModel.initialObserverDistance-.44)/.35;
      const strength=applyPortrait?R.clamp(fade,0,1):0;
      // Animated optical filaments turn on the display grid. A steady disk
      // still reuses its full geodesic, sky and glow caches during playback.
      const movingDisk=extended&&strength>0;
      const nextDisplayKey=[renderVersion,skyLit,skyTurn,fullSizeSky&&size.width*size.height>1e6,state.exposure,state.band,state.display,size.width,size.height,movingDisk?state.time:0,movingDisk?yaw:0].join(":");
      metrics.frameMs=jobs.frameMs;metrics.budgetScale=jobs.budgetScale;
      if(nextDisplayKey===displayKey)return;
      // Both resolutions share the same disk sampling path. Scaling the sky
      // on a horizontal drag must never resample or quantize the disk rim.
      const images=displayImages(),stars=skyLit?renderSky(size,fullSizeSky):null;
      const backdrop=opticalBackdrop();
      // Signed Stokes V and categorical diagnostics replace the intensity
      // colour completely. They need a valid sampler, but no bloom pyramid.
      if(useGlow)updateGlow(size,images[0],backdrop?null:stars);
      // Changing the drawing buffer clears it. A settled trace can span many
      // frames, so keep the last image until its replacement is composited.
      if(canvas.width!==size.width)canvas.width=size.width;
      if(canvas.height!==size.height)canvas.height=size.height;
      const compositeStarted=performance.now();gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.viewport(0,0,size.width,size.height);gl.useProgram(displayProgram.p);
      sampler(displayProgram,"uImage",0,images[0]);sampler(displayProgram,"uStokes",1,images[1]);sampler(displayProgram,"uDiagnostic",2,target.images[2]);sampler(displayProgram,"uGlow",3,useGlow?glowImage():diskTexture);
      gl.uniform1f(displayProgram.u.uEdgeRadius,taaValid||refineValid?1.35:0);
      if(stars)sampler(displayProgram,"uStars",4,stars);else gl.uniform1i(displayProgram.u.uStars,0);
      gl.uniform1i(displayProgram.u.uAddStars,stars?1+Number(backdrop):0);
      gl.uniform1f(displayProgram.u.uSkyExposure,state.exposure||1);
      gl.uniform1f(displayProgram.u.uPortrait,strength);
      if(strength>0){
        const u=displayProgram.u,roll=(currentModel.roll||0)*Math.PI/180,shadow=projectedShadow(currentModel);
        const launchYaw=extended?yaw:traceYaw,camera=observer(currentModel,launchYaw);
        const elevation=camera.position[2]/camera.r;
        let diskScale=1;
        if(extended){
          // Fit the drawn rim to the foreground-obscured opening. Its
          // apparent centre shifts most at grazing incidence. Use the lens
          // at launch on a journey, where the zoom readout tracks radius.
          const zoom=Number.isFinite(state.flightLens)?state.flightLens/distance:state.viewZoom;
          const approach=R.clamp((zoom-1)/2.5,0,1);
          diskScale=.75*(1+(1-approach)**2);
          shadow.offset*=1-2*approach**2*(1-Math.abs(elevation));
        }
        gl.uniform1i(u.uDiskStyle,diskStyle);
        // The traced source can be cropped, never stretched past its edges.
        gl.uniform1f(u.uDiskScale,Math.max(1,diskScale));
        gl.uniform1f(u.uSpin,currentModel.spin);
        gl.uniform1f(u.uCharge,currentModel.charge);
        gl.uniform1f(u.uShadowRadius,diskScale*traceLens*shadow.radius);
        gl.uniform2f(u.uShadowShape,shadow.offset,shadow.aspect);
        gl.uniform2f(u.uRoll,Math.cos(roll),Math.sin(roll));
        gl.uniform1f(u.uElevation,elevation);
        gl.uniform1f(u.uAzimuth,launchYaw+camera.orbit);
        // The orbiting observer looks ahead. Project the incoming radial
        // direction in its local screen so the artwork follows the hole.
        if(currentModel.orbit){
          const ray=[...camera.position.map(x=>-x/camera.r),-1];
          const axis=camera.basis.map(v=>R.metricDot(v,ray,camera.g));
          const focal=traceLens*camera.r/axis[2];
          gl.uniform2f(u.uShadowOrigin,axis[0]*focal,axis[1]*focal);
        }else gl.uniform2f(u.uShadowOrigin,0,0);
        const focal=traceLens*Math.min(camera.r,80);
        const scales=[size.width/focal,size.height/focal,1];
        gl.uniformMatrix3fv(u.uDustBasis,false,camera.basis.flatMap((axis,i)=>axis.slice(0,3).map(x=>x*scales[i])));
        gl.uniform1f(u.uDiskClock,state.time);
      }
      // Exposure only composites existing float buffers and never rebuilds the
      // model, disk/spectrum table, observer or geodesics.
      gl.uniform2f(displayProgram.u.uOutput,size.width,size.height);gl.uniform1i(displayProgram.u.uDither,enhanced?1:0);gl.uniform1f(displayProgram.u.uExposure,(state.exposure||1)*traceGain);
      gl.uniform1i(displayProgram.u.uBand,["visible","xray","radio","bolometric"].indexOf(state.band));gl.uniform1i(displayProgram.u.uDisplay,["intensity","linear","circular","accuracy"].indexOf(state.display));const query=jobs.startTiming();gl.drawArrays(gl.TRIANGLES,0,6);jobs.finishTiming(query,"composite",performance.now()-compositeStarted);
      jobs.submitFrame({started,sampled:retrace&&!quality,volume,limitQueue});
      displayKey=nextDisplayKey;metrics.displayGain=traceGain;metrics.radianceReference=profile.reference;metrics.frames++;metrics.composites++;
    }
    function resetSimulation(){
      jobs.resetBudget();
      fluidData.updateVolumeLifetime(A.scenes[state.scene].flow);
      fluidData.clearDynamicFrames();geometryKey="";metrics.latestSimulationTime=metrics.historyEndTime;metrics.solverProgressTime=metrics.historyEndTime;metrics.observationTime=null;metrics.simulationTime=null;metrics.historyMissing=false;metrics.waitingForData=false;
      if(metrics.dataStatus==="error")profileKey="";
      fluidData.continuation?.reset();onNeedsFrame();
    }
    function setSolverActive(value){
      if(document.hidden){jobs.resetBudget();lastWall=null;}
      fluidData.continuation?.setActive(Boolean(value));
    }
    function dispose(){if(disposed)return;disposed=true;fluidData.dispose();if(bandFence)gl.deleteSync(bandFence);bandFence=null;band=null;clearTimeout(timer);jobs.dispose();discardTarget();glowLevels.forEach(level=>{deleteTarget(level.down);deleteTarget(level.up);});glowLevels=[];Object.values(skyTargets).forEach(deleteTarget);skyTargets={};textures.forEach(t=>gl.deleteTexture(t));textures.clear();metrics.registeredTextures=0;resources.reverse().forEach(f=>f());}
    return {kind:"webgl",physical:true,metrics,count:()=>metrics.raySamples,draw,resetSimulation,setSolverActive,refine(){refinementDue=true;onNeedsFrame();},recomposite(){displayKey="";},dispose,
      // Full synchronous test readback intentionally waits for GPU completion;
      // production diagnostics above never issue a blocking typed-array read.
      // Raw readback remains a single-ray scientific oracle. Display readback
      // optionally returns linear averaged Stokes/radiance, with unaveraged
      // diagnostic codes from the latest completed sample in either case.
      // While the sky is deferred, radiance holds no starlight; sky then carries
      // the escape map (direction x g x weight, weight), averaged like radiance.
      readback({display=false}={}){if(!target)return null;gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);const averaged=display&&accumulated();
        const read=(source,attachment)=>{gl.bindFramebuffer(gl.FRAMEBUFFER,source.fbo);const data=new Float32Array(target.width*target.height*4);gl.readBuffer(gl.COLOR_ATTACHMENT0+attachment);gl.readPixels(0,0,target.width,target.height,gl.RGBA,gl.FLOAT,data);return data;};
        const outputs=[0,1,2].map(i=>averaged&&i<2?read(accumulationTargets[accumulationIndex],i):read(target,i)),sky=skyDeferred?(averaged?read(accumulationTargets[accumulationIndex],2):read(target,3)):null;
        gl.readBuffer(gl.COLOR_ATTACHMENT0);gl.bindFramebuffer(gl.FRAMEBUFFER,null);jobs.diagnosticMetrics(outputs[2],renderVersion,state.time);return {width:target.width,height:target.height,renderVersion,samples:averaged?progressiveSamples:1,radiance:outputs[0],stokes:outputs[1],diagnostic:outputs[2],skyDeferred,sky};}};
  }
  // Submit the shaders and return a check that never blocks. Browsers without
  // parallel compilation get null and let create() wait for the driver.
  const precompile=canvas=>create({canvas},true);
  globalThis.BlackHolePhysicalRenderer=Object.freeze({create,precompile});
})();
