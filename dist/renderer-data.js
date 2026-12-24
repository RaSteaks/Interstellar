"use strict";

// GRMHD histories, their textures and the MRI volume. The renderer reads the
// current textures here and is told through invalidate() callbacks what to redo.
(() => {
  // The renderer is also hosted by verification pages outside dist/.
  const dataUrl=typeof document!=="undefined"?document.currentScript?.src:null;
  // Keep CPU packing, texture accounting and the frame budget in lockstep:
  // every cell has 12 values, 32-bit in 2D and 16-bit in 3D. Only the legacy continuation is fixed at 64²;
  // native 3D history obtains all spatial dimensions from its manifest.
  const MAX_FLUID_FRAMES=169,MAX_DYNAMIC_SLOTS=128,HISTORY_WIDTH=64,HISTORY_CELLS=HISTORY_WIDTH*HISTORY_WIDTH,RECORD_COMPONENTS=12,RGBA_COMPONENTS=4;
  function create({gl,state,metrics,verification,texture,textures,invalidate,prepareVolume,isDisposed,onNeedsFrame,onStatus,onDatasetReady,onDataProgress}){
    const A=globalThis.BlackHoleAstrophysics,P=globalThis.BlackHolePlasma;
    // A complete 1-texel volume keeps the shared shader valid on all
    // scenes, including before the first verified turbulence data arrives.
    const turbulenceTexture=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D,turbulenceTexture);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_S,gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_R,gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,1,1,1,0,gl.RG,gl.UNSIGNED_BYTE,new Uint8Array([85,85]));
    textures.add(turbulenceTexture);
    metrics.turbulenceStatus="idle";
    const empty=texture(1,1,new Float32Array(4),1),emptyFluidFrames={times:new Float32Array([0]),layers:new Int32Array([0]),count:1};
    let fluidTextures=[empty,empty,empty],simulation=null,continuation=null,historyFrameCount=0,fluidLayerCount=1,dynamicFrames=new Map(),fluidFrameCache=null,fluidFrameCacheDirty=true,loading=null,simulationKey="",simulationSerial=0;
    function invalidateFluidFrameCache(){fluidFrameCacheDirty=true;invalidate.band();}
    function discardFluidTextures(){
      for(const t of fluidTextures)if(t!==empty){gl.deleteTexture(t);textures.delete(t);}
      fluidTextures=[empty,empty,empty];metrics.registeredTextures=textures.size;
    }
    async function requestTurbulence(){
      metrics.turbulenceStatus="loading";
      try{
        const data=await P.loadTurbulence();
        if(isDisposed())return;
        gl.bindTexture(gl.TEXTURE_3D,turbulenceTexture);
        gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,data.width,data.height,data.depth,0,gl.RG,gl.UNSIGNED_BYTE,data.bytes);
        if(gl.getError()!==gl.NO_ERROR)throw new Error("MRI volume upload failed");
        metrics.turbulenceStatus="ready";
      }catch(error){
        if(isDisposed())return;
        metrics.turbulenceStatus="error";
        metrics.turbulenceError=error.message;
      }
      // A paused image may already have finished refining the smooth base.
      // Invalidate that image only if this source is still being viewed.
      if(A.scenes[state.scene].diskTemperature){
        invalidate.geometry();invalidate.band();invalidate.history();onNeedsFrame();
      }
    }
    let releaseTimer=0,cancelUpload=null;
    function releaseVolume(){
      clearTimeout(releaseTimer);releaseTimer=0;
      if(simulationKey!=="grmhd3d")return;
      simulationSerial++;
      if(loading)P.releaseSimulation(simulationKey);
      cancelUpload?.();cancelUpload=null;
      simulationKey="";invalidate.profile();loading=null;simulation=null;historyFrameCount=0;fluidLayerCount=1;
      discardFluidTextures();fluidFrameCacheDirty=true;
      metrics.dataStatus="idle";metrics.dataError=null;metrics.continuationStatus="idle";
      metrics.grmhdResolution=null;metrics.grmhdFrames=0;metrics.nativeDiagnostics=null;
      metrics.solverTextureBytes=metrics.solverCpuCacheBytes=metrics.historyCpuBytes=metrics.solverMemoryBytes=metrics.totalDataMemoryBytes=0;
    }
    function updateVolumeLifetime(flow){
      if(simulationKey!=="grmhd3d")return;
      if(flow==="grmhd3d"){clearTimeout(releaseTimer);releaseTimer=0;return;}
      // A quick comparison can reuse a finished volume. A different history
      // needs the same sampler slots, and partial uploads are never reusable.
      if(!simulation||flow==="grmhd"){releaseVolume();return;}
      if(!releaseTimer)releaseTimer=setTimeout(releaseVolume,verification.volumeGraceMs??15000);
    }
    function checkUpload(){
      const error=gl.getError();
      if(error!==gl.NO_ERROR)throw new Error(`GPU 无法容纳该三维历史（WebGL ${error}）`);
    }
    async function uploadVolume(fields,metadata){
      const [nr,nt,np]=metadata.resolution,frames=metadata.times.length;
      gl.activeTexture(gl.TEXTURE0);
      for(let i=0;i<fields.length;i++){
        fluidTextures[i]=texture(nt,nr,null,np*frames,gl.RGBA16F);
        checkUpload();
      }
      // Yield between snapshots. Cancellation also resolves the pending
      // wait on hidden pages, where animation callbacks may never fire.
      for(let frame=0;frame<frames;frame++){
        const proceed=await new Promise(resolve=>{
          const id=requestAnimationFrame(()=>resolve(true));
          cancelUpload=()=>{cancelAnimationFrame(id);resolve(false);};
        });
        if(!proceed)return false;
        cancelUpload=null;
        gl.activeTexture(gl.TEXTURE0);
        const offset=frame*np;
        for(let i=0;i<fields.length;i++){
          gl.bindTexture(gl.TEXTURE_2D_ARRAY,fluidTextures[i]);
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,offset,nt,nr,np,gl.RGBA,gl.HALF_FLOAT,fields[i],offset*nr*nt*RGBA_COMPONENTS);
        }
        checkUpload();
      }
      return true;
    }
    function requestSimulation(m){
      const dataset=m.dataset||"grmhd-torus";
      if(simulationKey===dataset&&(simulation||loading)){
        if(simulation)onDatasetReady?.(dataset,simulation.metadata);
        return;
      }
      const serial=++simulationSerial;simulationKey=dataset;simulation=null;continuation?.destroy();continuation=null;
      discardFluidTextures();historyFrameCount=0;fluidLayerCount=1;dynamicFrames.clear();invalidateFluidFrameCache();
      metrics.dataStatus="loading";metrics.dataProgress=null;metrics.dataError=null;metrics.grmhdResolution=null;metrics.grmhdFrames=0;metrics.nativeDiagnostics=null;metrics.continuationStatus="loading";onStatus?.(dataset==="grmhd3d"?"正在校验和载入原生三维 GRMHD 快照…":"正在载入热流历史与持续求解器。");
      const layerLimit=gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
      loading=P.loadSimulation(dataset,metadata=>{
        if(isDisposed()||serial!==simulationSerial)throw new Error("Superseded GRMHD load");
        const slices=metadata.resolution[2]??1,frames=metadata.times.length+(slices>1?0:MAX_DYNAMIC_SLOTS);
        if(frames>MAX_FLUID_FRAMES)throw new Error("GRMHD history and cache exceed the shader frame budget");
        if(frames*slices>layerLimit){
          metrics.dataError=`这组 GRMHD 数据需要 ${frames*slices} 层纹理，当前 GPU 最多支持 ${layerLimit} 层。请选择其他场景。`;
          throw new Error(metrics.dataError);
        }
        if(metadata.spin!==m.spin||metadata.charge!==m.charge)throw new Error("GRMHD dataset and selected metric disagree");
      },progress=>{
        if(isDisposed()||serial!==simulationSerial)return;
        metrics.dataProgress=progress;onDataProgress?.();
      }).then(async data=>{
        if(isDisposed()||serial!==simulationSerial)return;
        const {metadata,records}=data,[nr,nt,np=1]=metadata.resolution;
        const cells=nr*nt,cacheSlots=np>1?0:MAX_DYNAMIC_SLOTS,frames=metadata.times.length;
        const fields=data.fields??P.simulationFields(records,metadata);
        if(fields.some(field=>field.length!==cells*np*frames*RGBA_COMPONENTS))throw new Error("GRMHD history has an unexpected record count");
        if(np>1){
          // Only compile and allocate after capacity and integrity checks.
          prepareVolume();
          if(!await uploadVolume(fields,metadata))return;
          P.releaseSimulation(dataset);
        }else{
          fluidTextures=fields.map(field=>{
            const layers=new Float32Array(cells*(frames+cacheSlots)*RGBA_COMPONENTS);
            layers.set(field);return texture(nt,nr,layers,frames+cacheSlots);
          });
          checkUpload();
        }
        loading=null;simulation={metadata,exposure:data.exposure};historyFrameCount=frames;fluidLayerCount=(frames+cacheSlots)*np;
        metrics.solverTextureBytes=3*cells*fluidLayerCount*RGBA_COMPONENTS*fields[0].BYTES_PER_ELEMENT;metrics.solverCpuCacheBytes=cacheSlots*cells*RECORD_COMPONENTS*Float32Array.BYTES_PER_ELEMENT;metrics.historyCpuBytes=records?.byteLength??0;metrics.solverMemoryBytes=metrics.solverTextureBytes+metrics.solverCpuCacheBytes;metrics.totalDataMemoryBytes=metrics.solverMemoryBytes+metrics.historyCpuBytes;
        metrics.dataStatus="ready";metrics.grmhdResolution=metadata.resolution;metrics.grmhdFrames=metadata.times.length;metrics.grmhdSpin=metadata.spin;metrics.historyEndTime=metadata.times[metadata.times.length-1];metrics.latestSimulationTime=metrics.historyEndTime;metrics.solverProgressTime=metrics.historyEndTime;metrics.cacheSlots=cacheSlots;metrics.nativeDiagnostics=np>1?{maxDivB:metadata.maxDivB,maxVelocityNormError:metadata.maxVelocityNormError,frameDiagnostics:metadata.frameDiagnostics}:null;
        dynamicFrames.clear();invalidateFluidFrameCache();invalidate.geometry();invalidate.profile();
        if(np>1){metrics.continuationStatus="finite-3d";metrics.continuationFallback=false;onDatasetReady?.(dataset,metadata);onStatus?.("全局三维 GRMHD 快照已载入；后续演化由独立求解器计算。");onNeedsFrame();return;}
        const factory=globalThis.BlackHoleGrmhdContinuation;
        if(factory){
          const checkpoint=metadata.checkpoint;
          continuation=factory.create({
            historyEndTime:metrics.historyEndTime,
            workerUrl:new URL("./grmhd-worker.js?v=a230423bb1bd",dataUrl||document.baseURI).href,
            wasmUrl:"./solver/grmhd-runtime.wasm?v=ae37ced5a61d",
            checkpointUrl:"./data/grmhd-torus.checkpoint.bin.gz?v=cca0365c3cb7",
            checkpointSpec:{sha256:checkpoint?.sha256,time:checkpoint?.time,stateCount:checkpoint?.stateCount,boundaryRows:checkpoint?.boundaryRows,boundaryWidth:checkpoint?.boundaryWidth,cells:metadata.resolution?.[0]*metadata.resolution?.[1],components:metadata.components?.length},
            onReady:info=>{metrics.continuationStatus="ready";metrics.solverProgressTime=Math.max(metrics.solverProgressTime,info.time);metrics.solverDiagnosticNames=info.diagnosticNames||[];if(A.scenes[state.scene].flow==="grmhd")onStatus?.("热流检查点已恢复；播放会在后台分批推进。");onNeedsFrame();},
            onProgress:info=>{metrics.continuationStatus=info.status;metrics.solverProgressTime=Math.max(metrics.solverProgressTime,info.latestTime||info.simulationTime||metrics.solverProgressTime);metrics.solverStepRate=info.stepRate||0;metrics.pendingSnapshots=info.pendingSnapshots||0;onNeedsFrame();},
            onSnapshot:entry=>{if(!uploadDynamicSnapshot(entry))return;metrics.solverDiagnostics=entry.diagnostics;metrics.latestSimulationTime=Math.max(metrics.latestSimulationTime,entry.time);onNeedsFrame();},
            onError:error=>{metrics.continuationStatus=error.kind==="load"?"unavailable":"failed";metrics.continuationError=error.message;metrics.continuationFallback=true;onStatus?.(error.kind==="load"?"持续求解器未能加载，已回退到有限片段播放。":"持续求解器停止，保留最后有效画面并回退到有限片段。");onNeedsFrame();}
          });
          metrics.continuationStatus="loading";
          continuation.start();
        } else {
          metrics.continuationStatus="unavailable";metrics.continuationFallback=true;onStatus?.("当前浏览器不支持持续求解，已回退到有限片段播放。");
        }
        if(A.scenes[state.scene].flow==="grmhd")onStatus?.("热流历史已载入；播放可继续生成 t>800 的状态。");
        onNeedsFrame();
      }).catch(error=>{
        if(isDisposed()||serial!==simulationSerial)return;
        if(loading&&dataset==="grmhd3d")P.releaseSimulation(dataset);
        loading=null;simulation=null;discardFluidTextures();historyFrameCount=0;fluidLayerCount=1;dynamicFrames.clear();invalidateFluidFrameCache();
        metrics.dataStatus="error";metrics.dataError??="GRMHD 历史未能载入，请选择热盘场景或刷新重试。";
        metrics.continuationStatus="unavailable";onStatus?.(metrics.dataError);console.error("GRMHD history unavailable",error);onNeedsFrame();
      });
    }
    function uploadLayer(t,layer,data){gl.bindTexture(gl.TEXTURE_2D_ARRAY,t);gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,layer,HISTORY_WIDTH,HISTORY_WIDTH,1,gl.RGBA,gl.FLOAT,data);}
    function uploadDynamicSnapshot(entry){
      if(!simulation||entry.records.length!==HISTORY_CELLS*RECORD_COMPONENTS)return false;
      const layer=historyFrameCount+(entry.slot%MAX_DYNAMIC_SLOTS);
      const [fluid,velocity,magnetic]=P.simulationFields(entry.records,simulation.metadata);
      uploadLayer(fluidTextures[0],layer,fluid);uploadLayer(fluidTextures[1],layer,velocity);uploadLayer(fluidTextures[2],layer,magnetic);
      dynamicFrames.set(entry.slot%MAX_DYNAMIC_SLOTS,{...entry,layer});if(dynamicFrames.size>MAX_DYNAMIC_SLOTS)dynamicFrames.delete(dynamicFrames.keys().next().value);invalidateFluidFrameCache();invalidate.geometry();return true;
    }
    function fluidFrameUniforms(){
      if(!simulation)return emptyFluidFrames;
      if(!fluidFrameCacheDirty&&fluidFrameCache)return fluidFrameCache;
      const dynamic=Array.from(dynamicFrames.values()).sort((a,b)=>a.time-b.time);
      // Once the circular cache has moved past a gap, retaining the old 0–800
      // history would make the shader interpolate across missing physical time.
      // Dropping that history makes the gap explicit: out-of-window emission is
      // zero and the UI reports a history-missing diagnostic.
      const keepHistory=!dynamic.length||dynamic[0].time<=metrics.historyEndTime+20.0001;
      const frames=[];
      if(keepHistory)for(let i=0;i<historyFrameCount;i++)frames.push({time:simulation.metadata.times[i],layer:i});
      for(const entry of dynamic)frames.push({time:entry.time,layer:entry.layer});
      frames.sort((a,b)=>a.time-b.time);
      const count=Math.min(MAX_FLUID_FRAMES,frames.length),times=new Float32Array(MAX_FLUID_FRAMES),layers=new Int32Array(MAX_FLUID_FRAMES);
      for(let i=0;i<count;i++){times[i]=frames[i].time;layers[i]=frames[i].layer;}
      metrics.historyMissing=Boolean(dynamic.length&&!keepHistory);
      fluidFrameCache={times,layers,count};fluidFrameCacheDirty=false;return fluidFrameCache;
    }
    function clearDynamicFrames(){dynamicFrames.clear();invalidateFluidFrameCache();}
    function dispose(){releaseVolume();continuation?.destroy();}
    return {turbulenceTexture,requestTurbulence,updateVolumeLifetime,requestSimulation,fluidFrameUniforms,clearDynamicFrames,dispose,
      get fluidTextures(){return fluidTextures;},get simulation(){return simulation;},get continuation(){return continuation;},get loading(){return loading;}};
  }
  globalThis.BlackHoleRendererData=Object.freeze({create,MAX_DYNAMIC_SLOTS});
})();
