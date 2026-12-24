"use strict";

// GPU job queue and adaptive ray budget: frame fences, timing queries, the
// asynchronous diagnostic readback and the sampling level they select.
(() => {
  // Discrete sampling levels avoid reallocating float targets for every small
  // timing fluctuation. GPU work, rather than monitor refresh, owns the budget.
  const FRAME_TARGET=36,COST_RATIO=1.35,DIAGNOSTIC_INTERVAL=250,STOKES_BAND=64000;
  function create({gl,gpuTimer,state,metrics,verification,isDisposed,getTarget,getVersion,hasSimulation,onNeedsFrame}){
    const A=globalThis.BlackHoleAstrophysics;
    let ema=25,frameCounter=0,budgetScale=1,gpuPollTimer=0;
    const gpuJobs=[],frames=[];
    let diagnosticRequested=false,diagnosticTimer=0,lastDiagnosticAt=-Infinity,budgetLevel=0,budget=null;
    let frameWaiting=false,lastDone=0;
    function timing(kind,ms,source,version,frame){
      // Completion polling can observe several frames together; an older
      // completion must not overwrite the newest displayed timing.
      if(frame>=(metrics[kind+"TimingFrame"]??-1)){metrics[kind+"Ms"]=ms;metrics[kind+"TimingSource"]=source;metrics[kind+"TimingFrame"]=frame;}
      if(kind==="trace"||kind==="composite")metrics.timingSource=metrics.traceTimingSource===metrics.compositeTimingSource?metrics.traceTimingSource:"mixed";
      metrics.timingSamples.push({kind,ms,source,version,frame});if(metrics.timingSamples.length>240)metrics.timingSamples.splice(0,metrics.timingSamples.length-240);
    }
    function deleteJob(job){if(job.query)gl.deleteQuery(job.query);if(job.fence)gl.deleteSync(job.fence);if(job.buffer)gl.deleteBuffer(job.buffer);}
    function diagnosticMetrics(data,version,time,frame=frameCounter){
      let unfinished=0,invalid=0;for(let i=0;i<data.length;i+=4){if(data[i]===0)unfinished++;if(data[i]===4)invalid++;}
      if(frame<(metrics.diagnosticFrame??-1))return;
      metrics.unfinishedRays=unfinished;metrics.invalidRays=invalid;// Keep the original diagnostic frame/time fields beside the buffer version.
      metrics.diagnosticFrame=frame;metrics.diagnosticVersion=version;metrics.diagnosticTime=time;metrics.diagnosticCurrent=version===getVersion();
    }
    // Keep frame fences in submission order, independent of the bounded
    // diagnostic query history. One poll can observe several completions:
    // count that interval once and discard it if it spans different grids.
    function finishFrames(now){
      const first=frames[0];
      let count=0,valid=true;
      while(frames.length){
        const job=frames[0],status=gl.clientWaitSync(job.fence,0,0);
        if(status===gl.TIMEOUT_EXPIRED)break;
        if(status===gl.WAIT_FAILED||job.samples!==first.samples)valid=false;
        if(status!==gl.WAIT_FAILED&&!verification.disableTimers&&job.version===getVersion()){
          timing("endToEnd",now-job.start,"gpu-fence-wall-upper-bound",job.version,job.frame);
        }
        deleteJob(job);frames.shift();count++;
      }
      if(!count)return;
      const busy=(now-Math.max(lastDone,first.start))/count;
      lastDone=now;
      if(valid&&first.samples&&first.samples===budget?.samples&&!document.hidden&&busy>0&&now-first.start<1000){
        budget.samples.push(busy);budget.lastSignal=now;
        metrics.busyMs=busy;metrics.budgetTimingSource="fence-busy";
      }
      const wake=frameWaiting||metrics.volumeGpuBusy;
      metrics.framesInFlight=frames.length;metrics.volumeGpuBusy=frames.some(job=>job.volume);
      frameWaiting=false;
      if(wake&&!document.hidden)onNeedsFrame();
    }
    function pollGpuJobs(){
      gpuPollTimer=0;if(isDisposed())return;const now=performance.now(),disjoint=gpuTimer&&gl.getParameter(gpuTimer.GPU_DISJOINT_EXT);let diagnosticFinished=false;
      finishFrames(now);
      for(let i=gpuJobs.length-1;i>=0;i--){
        const job=gpuJobs[i];let ready;
        // Old timing queries remain useful under GPU backlog. Only image
        // diagnostics are version-specific; wait for their fence before reuse.
        if(job.query)ready=disjoint||gl.getQueryParameter(job.query,gl.QUERY_RESULT_AVAILABLE);
        else {const status=gl.clientWaitSync(job.fence,0,0);ready=status!==gl.TIMEOUT_EXPIRED;if(status===gl.WAIT_FAILED)job.failed=true;}
        // Reading a buffer also waits for later passes of the same frame to be
        // decoded, including their first pipeline build. Let them finish first.
        if(!ready||(job.kind==="diagnostic"&&!job.failed&&frames.some(entry=>entry.frame<=job.frame)))continue;
        // Every asynchronous result belongs to exactly one float-buffer render.
        // A camera/physics/quality change makes all older diagnostics obsolete.
        if(!job.failed){
          if(job.query){
            const ms=disjoint?job.cpu:gl.getQueryParameter(job.query,gl.QUERY_RESULT)/1e6;timing(job.kind,ms,disjoint?"cpu-submission-disjoint":"gpu-query",job.version,job.frame);
          }else if(job.kind==="diagnostic"){
            // Moving frames may finish after the observation advances. Publish
            // their provenance with diagnosticCurrent=false rather than starving
            // slow devices of every sampled diagnostic; settling still reads exactly.
            const data=new Float32Array(job.length);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,job.buffer);gl.getBufferSubData(gl.PIXEL_PACK_BUFFER,0,data);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);diagnosticMetrics(data,job.version,job.time,job.frame);
          }
        }
        if(job.kind==="diagnostic")diagnosticFinished=true;
        deleteJob(job);gpuJobs.splice(i,1);
      }
      metrics.diagnosticPending=gpuJobs.some(job=>job.kind==="diagnostic"&&job.version===getVersion());
      if(diagnosticFinished&&diagnosticRequested&&!document.hidden)onNeedsFrame();
      if(gpuJobs.length||frames.length)gpuPollTimer=setTimeout(pollGpuJobs,4);
    }
    function enqueueJob(job){
      gpuJobs.push(job);if(gpuJobs.length>24){
        // Retain the single diagnostic PBO until its fence completes. Timing
        // history is bounded independently so backlog cannot multiply readbacks.
        let index=gpuJobs.findIndex(entry=>entry.kind!=="diagnostic"&&entry.kind!=="trace");
        if(index<0)index=gpuJobs.findIndex(entry=>entry.kind!=="diagnostic");
        const old=gpuJobs.splice(index,1)[0];deleteJob(old);
      }if(!gpuPollTimer)gpuPollTimer=setTimeout(pollGpuJobs,4);
    }
    function startTiming(){if(!gpuTimer)return null;const query=gl.createQuery();gl.beginQuery(gpuTimer.TIME_ELAPSED_EXT,query);return query;}
    function finishTiming(query,kind,cpu){
      if(query){gl.endQuery(gpuTimer.TIME_ELAPSED_EXT);enqueueJob({query,kind,cpu,version:getVersion(),frame:frameCounter});}
      else timing(kind,cpu,"cpu-submission",getVersion(),frameCounter);
    }
    function queueDiagnostic(force=false){
      const target=getTarget();
      if(verification.disableTimers||!diagnosticRequested||isDisposed()||document.hidden||!target)return;
      // At most one full PBO readback is in flight. Keep the newest request, not
      // a queue of obsolete frames, and obtain exact counts after settling.
      if(gpuJobs.some(job=>job.kind==="diagnostic"))return;
      const wait=DIAGNOSTIC_INTERVAL-(performance.now()-lastDiagnosticAt);
      if(!force&&wait>0){if(!diagnosticTimer)diagnosticTimer=setTimeout(()=>{diagnosticTimer=0;onNeedsFrame();},wait);return;}
      clearTimeout(diagnosticTimer);diagnosticTimer=0;diagnosticRequested=false;lastDiagnosticAt=performance.now();
      gl.bindFramebuffer(gl.FRAMEBUFFER,target.fbo);
      const length=target.width*target.height*4,buffer=gl.createBuffer();gl.bindBuffer(gl.PIXEL_PACK_BUFFER,buffer);gl.bufferData(gl.PIXEL_PACK_BUFFER,length*4,gl.STREAM_READ);
      gl.readBuffer(gl.COLOR_ATTACHMENT2);gl.readPixels(0,0,target.width,target.height,gl.RGBA,gl.FLOAT,0);gl.readBuffer(gl.COLOR_ATTACHMENT0);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);
      const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);enqueueJob({kind:"diagnostic",buffer,fence,length,version:getVersion(),time:state.time,frame:frameCounter});gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.flush();metrics.diagnosticPending=true;metrics.diagnosticReadbacks++;
    }
    function adaptBudget(m,size,active,duration,now){
      if(Number.isFinite(verification.rayBudget))return;
      if(!active){
        // A pause interrupts the sampling window, but does not invalidate
        // measured costs if the same grid and rendering path are resumed.
        if(budget&&!budget.idle){budget.samples=[];budget.direction=0;budget.idle=true;}
        return;
      }
      // Eased zoom changes the view every frame. A partial preview would
      // never finish, and an oversized last draw can stall the first settled
      // fence on Metal. Fit only these paused radio previews in one strip.
      const zoomPreview=m.flow==="grmhd"&&state.paused&&state.viewZoom!==state.zoom;
      const key=[state.scene,state.band,state.display,size.width,size.height,state.density,zoomPreview,
        m.diskTemperature&&!state.interacting,m.recorded&&hasSimulation(),m.diskTemperature&&metrics.turbulenceStatus].join(":");
      if(budget?.key!==key){
        const levels=budgetLevels(m,size,zoomPreview);
        budget={key,levels,samples:[],lastSignal:0,resumed:0,load:1,stable:false,direction:0,changes:[]};
        budgetLevel=levels.length-1;budgetScale=levels[budgetLevel].scale;
        metrics.budgetLevel=budgetLevel;metrics.budgetTimingSource="frame-wall";ema=25;
      }
      if(budget.idle){budget.idle=false;budget.resumed=now;}
      if(!budget.lastSignal||now-Math.max(budget.lastSignal,budget.resumed)>1000){
        // Without a recent fence, elapsed frame time is only a scheduling
        // fallback. Do not mix those estimates into the measured cost curve.
        if(budget.lastSignal){budget=null;metrics.budgetTimingSource="frame-wall";return;}
        if(!(duration>0&&duration<1000))return;
        ema=.9*ema+.1*duration;
        if(frameCounter%12===0){
          if(ema>FRAME_TARGET&&budgetLevel>0)selectLevel(budgetLevel-1);
          else if(ema<24&&budgetLevel<budget.levels.length-1)selectLevel(budgetLevel+1);
        }
        return;
      }
      const samples=budget.samples;
      const slow=!budget.stable&&samples.length>=3&&samples.slice(0,3).every(ms=>ms>75);
      if(!slow&&samples.length<9)return;
      const sorted=samples.splice(0,slow?3:9).sort((a,b)=>a-b);
      const median=sorted[Math.floor(sorted.length/2)];
      const kept=sorted.filter(ms=>ms>=.67*median&&ms<=1.5*median);
      const cost=Math.max(1,Math.round(slow?median:kept.reduce((sum,ms)=>sum+ms,0)/kept.length));
      ema=cost;
      if(budget.stable)checkLoad(cost,now);
      else measureLevel(cost,now);
    }
    function selectLevel(level,now){
      if(level===budgetLevel)return;
      // Jobs hold the old array. Their fences still bound the queue but can
      // no longer contribute a sample to this level, even on a quick return.
      budget.samples=[];
      if(budget.settled)budget.changes.push(now);
      budgetLevel=level;budgetScale=budget.levels[level].scale;metrics.budgetLevel=level;
    }
    function bestLevel(){
      const {levels,load}=budget,minimum=Math.min(...levels.map(level=>level.cost??Infinity));
      // Past the frame target, extra rays must also cost less per ray. A
      // volume tier that needs one more batch otherwise loses frames for
      // little detail.
      let best=0,rate=0;
      levels.forEach((level,i)=>{
        if(!level.cost)return;
        const gain=level.rays/level.cost;
        if(level.cost*load<=FRAME_TARGET||(level.cost<=COST_RATIO*minimum&&gain>rate))best=i;
        rate=Math.max(rate,gain);
      });
      return best;
    }
    function measureLevel(cost,now){
      const levels=budget.levels,top=levels.length-1;
      levels[budgetLevel].cost=cost/budget.load;
      // Probe across plateaus before rejecting a costly grid. A volume's
      // entire range lies below 64k, so compare its requested tier and floor.
      if(!budget.settled){
        const middle=Math.max(0,levels.findLastIndex(level=>level.rays<=64000));
        if(!levels[top].cost||levels[top].cost>FRAME_TARGET){
          if(!levels[middle].cost)return selectLevel(middle,now);
          if(levels[middle].cost>FRAME_TARGET&&!levels[0].cost)return selectLevel(0,now);
          if(levels[0].cost&&levels[middle].cost>Math.max(FRAME_TARGET,COST_RATIO*levels[0].cost)){
            if(middle>1&&!levels[1].cost)return selectLevel(1,now);
          }else if(top>middle+1&&!levels[top-1].cost)return selectLevel(top-1,now);
        }
        if(!levels[top].cost)return selectLevel(top,now);
      }
      selectLevel(bestLevel(),now);
      budget.stable=true;budget.settled=true;
    }
    function checkLoad(cost,now){
      const levels=budget.levels,current=levels[budgetLevel],ratio=cost/current.cost;
      let direction=0;
      if(ratio>1.2*budget.load)direction=1;
      if(ratio<.8*budget.load)direction=-1;
      if(!direction||direction!==budget.direction){budget.direction=direction;return;}
      budget.changes=budget.changes.filter(time=>now-time<30000);
      if(budget.changes.length>=2)return;
      budget.direction=0;budget.load=Math.abs(ratio-1)<.15?1:ratio;
      const best=bestLevel();
      // Only spend a probe when a second switch is available to return.
      if(direction>0&&cost>FRAME_TARGET*COST_RATIO&&budgetLevel>0&&!budget.changes.length){
        const rays=current.rays*FRAME_TARGET/cost;
        const lower=Math.max(0,levels.findLastIndex(level=>level.rays<=rays));
        if(!levels[lower].cost&&(best<=lower||best===budgetLevel)){
          budget.stable=false;selectLevel(lower,now);return;
        }
      }
      selectLevel(best,now);
    }
    // Test the real, rounded grids. Small viewports, the settled afterglow
    // floor and native volume tiers can collapse several requests into one.
    function budgetLevels(m,size,zoomPreview){
      const requested=state.density||160000,volume=m.flow==="grmhd3d";
      const top=volume?A.samplingTier(requested).volumeActive:Math.min(zoomPreview?STOKES_BAND:240000,requested);
      const steps=volume?A.samplingTiers.map(tier=>tier.volumeActive):[16000,32000,64000,128000];
      const floor=volume?16000:0,range=volume?top-floor:requested,levels=[];
      for(const cap of [...steps.filter(value=>value<top),top]){
        const scale=range?(cap-floor)/range:1;
        const grid=traceGrid(m,size,false,scale),rays=grid.width*grid.height;
        if(levels.at(-1)?.rays===rays)levels.pop();
        levels.push({scale,rays});
      }
      return levels;
    }
    function traceGrid(m,size,quality,scale=budgetScale){
      const requested=state.density||160000;
      // The cold annulus keeps evolving after the camera stops. At the drag
      // minimum its narrow lensed images break up, especially on throttled
      // animation clocks. Respect lower user settings and trade cadence for
      // detail only on the settled view. The GPU fence bounds the backlog.
      const settledDisk=m.diskTemperature&&!state.interacting&&state.display==="intensity";
      const minimum=settledDisk?Math.min(requested,128000):16000;
      // For a native volume only the headroom above the drag floor is
      // adaptive. Scaling the global request first would saturate every tier.
      const tier=m.flow==="grmhd3d"?A.samplingTier(requested):null;
      const active=tier?minimum+(tier.volumeActive-minimum)*scale:Math.max(minimum,requested*scale);
      const paused=Math.min(requested*2,tier?.volumePaused??650000);
      const budget=verification.rayBudget??Math.min(quality?paused:Math.min(active,240000),size.width*size.height);
      const aspect=size.width/size.height,height=Math.max(32,Math.floor(Math.sqrt(budget/aspect)));
      return {width:Math.max(32,Math.floor(height*aspect)),height};
    }
    function submitFrame({started,sampled,volume,limitQueue}){
      if(verification.disableTimers)timing("endToEnd",performance.now()-started,"cpu-submission",getVersion(),frameCounter);
      if(limitQueue||!verification.disableTimers){
        const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
        if(fence){
          const samples=!verification.disableTimers&&sampled?budget?.samples:null;
          frames.push({fence,start:started,version:getVersion(),frame:frameCounter,samples,volume:limitQueue&&volume});
          metrics.framesInFlight=frames.length;
          if(limitQueue&&volume)metrics.volumeGpuBusy=true;
          if(!gpuPollTimer)gpuPollTimer=setTimeout(pollGpuJobs,4);
          gl.flush();
        }
      }
    }
    function dispose(){
      clearTimeout(gpuPollTimer);clearTimeout(diagnosticTimer);
      frames.forEach(deleteJob);frames.length=0;gpuJobs.forEach(deleteJob);gpuJobs.length=0;
    }
    return {frames,finishFrames,startTiming,finishTiming,diagnosticMetrics,queueDiagnostic,adaptBudget,traceGrid,submitFrame,dispose,
      waitForFrame(){frameWaiting=true;},beginFrame(){frameCounter++;},requestDiagnostic(){diagnosticRequested=true;},resetBudget(){budget=null;},
      get frameMs(){return ema;},get budgetScale(){return budgetScale;}};
  }
  globalThis.BlackHoleRendererBudget=Object.freeze({create,STOKES_BAND});
})();
