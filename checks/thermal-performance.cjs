// Interleaved, warmed real-GPU comparison. Rotating the execution order keeps
// browser/context warm-up and GPU clock changes from favoring one renderer.
const fs=require('node:fs'),path=require('node:path'),assert=require('node:assert/strict');
const playwright=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.env.SIMULATION_BROWSER||'webkit';
assert.ok(['firefox','webkit'].includes(engine),'Use headless Firefox or WebKit');
const playback=process.argv.includes('--afterglow');
const [base='http://127.0.0.1:8765',baseline='http://127.0.0.1:8766']=process.argv.slice(2).filter(arg=>arg!=='--afterglow');
// A task-specific output folder preserves older hardware evidence when this
// same fixed-budget benchmark is rerun against a fresh local baseline snapshot.
const output=process.env.THERMAL_OUTPUT?path.resolve(process.env.THERMAL_OUTPUT):path.join(__dirname,'../verification/thermal');fs.mkdirSync(output,{recursive:true});
const percentile=(values,f)=>[...values].sort((a,b)=>a-b)[Math.min(values.length-1,Math.floor(values.length*f))];
// The animated disk uses time reconstruction and a separate sky. Measuring
// each draw with its own sync would serialize the entire bloom pyramid, so
// this mode only waits once, after the final composite.
async function compareAfterglow(browser,report){
 report.method='12 warm-up + 31 measured frames, alternating versions. MRI playback at 128000 requested primary rays. CPU clock through one synchronous pixel readback per completed frame, not isolated GPU time.';
 const pages=[];
 for(const [name,url] of [['baseline',baseline],['current',base]]){
  const page=await browser.newPage();
  page.on('pageerror',error=>report.errors.push(error.message));
  await page.goto(url+'/checks/physical-browser.html');await page.waitForFunction(()=>window.result);
  const device=await page.evaluate(async()=>{
   await runPhysicalCase({scene:'afterglow',observer:'infall',paused:false,density:128000,
    verification:{rayBudget:128000,disableTimers:true,displayEnhancements:true,deferSky:true}});
   const canvas=document.getElementById('cosmos'),gl=canvas.getContext('webgl2'),pixel=new Uint8Array(4);
   const debug=gl.getExtension('WEBGL_debug_renderer_info');
   window.measurePlayback=({width,height,zoom,drag,i})=>{
    if(canvas.width!==width)canvas.width=width;
    if(canvas.height!==height)canvas.height=height;
    caseState.time=(i+1)/30;caseState.viewZoom=caseState.zoom=zoom;
    caseState.interacting=drag;caseState.tilt=drag?4+.5*(i%2):4;
    const m=currentEngine.metrics,before=m.composites,edges=m.liveRefineBuilds;
    const start=performance.now();
    currentEngine.draw({width,height,scale:Math.min(width,height)*.028*zoom},0);
    gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,pixel);
    const ms=performance.now()-start;
    if(gl.getError()!==gl.NO_ERROR||m.composites!==before+1||m.turbulenceStatus!=='ready'||!m.skyLit)throw Error('Incomplete playback frame');
    return {ms,rays:m.raySamples,quality:m.traceQuality,liveEdges:m.liveRefineBuilds-edges};
   };
   return debug&&gl.getParameter(debug.UNMASKED_RENDERER_WEBGL);
  });
  pages.push(page);report.variants.push({name,url,device,samples:{},summary:{}});
 }
 for(const [mode,width,height,zoom,drag] of [['desktop',1280,800,1,false],['retina',2560,1600,1,false],['phone',780,1688,1,false],['drag',1280,800,1,true],['approach',1280,800,2.9,false]]){
  for(const variant of report.variants)variant.samples[mode]=[];
  for(let i=0;i<43;i++)for(let order=0;order<pages.length;order++){
   const index=(i+order)%pages.length;
   const sample=await pages[index].evaluate(options=>measurePlayback(options),{width,height,zoom,drag,i});
   if(i>=12)report.variants[index].samples[mode].push(sample);
  }
  for(const variant of report.variants){
   const samples=variant.samples[mode],ms=samples.map(s=>s.ms);
   assert.ok(samples.every(s=>s.quality==='interactive'&&s.rays===report.variants[0].samples[mode][0].rays));
   variant.summary[mode]={width,height,rays:samples[0].rays,medianMs:percentile(ms,.5),p95Ms:percentile(ms,.95),edgePasses:samples.reduce((sum,s)=>sum+s.liveEdges,0)};
  }
  console.log(mode,report.variants.map(variant=>variant.summary[mode]));
 }
 assert.deepEqual(report.errors,[]);
}
(async()=>{
 const browser=await playwright[engine].launch({headless:true});
 const report={method:'12 warm-up + 31 measured samples per mode and variant at the unchanged production budget 128000 (interactive) / 256000 (refined); interleaved order rotates each round; GPU timer queries for trace/composite; synchronous 1-pixel readback and CPU clock for completed end-to-end (includes command-buffer round trip); unchanged frames report zero GPU submissions',variants:[],errors:[]};
 report.browser=engine;report.version=browser.version();
 const descriptions=[{name:'baseline',url:baseline},{name:'matched-domain',url:base},{name:'production-domain',url:base}];
 try{
  if(playback)return await compareAfterglow(browser,report);
  const pages=[];
  for(const description of descriptions){
   const page=await browser.newPage({viewport:{width:800,height:650}});
   // Every variant pins verification.rayBudget below, which disables the adaptive
   // budget controller in dist/physical-renderer.js for all of them, so no page
   // needs (or can receive) per-variant budget instrumentation.
   page.on('pageerror',e=>report.errors.push(e.message));await page.goto(description.url+'/checks/physical-browser.html');await page.waitForFunction(()=>window.result);
   // Repeat the baseline's actual geometry for the code-only comparison.
   // The production variant uses the active release's own domain and camera.
   const geometry=description.name==='matched-domain'?report.variants[0].geometry:{};
   const measurement=await page.evaluate(async geometry=>{
    document.getElementById('cosmos').width=1280;document.getElementById('cosmos').height=800;
    const result=await runPhysicalCase({scene:'quasar',tilt:18,density:128000,observer:'static',verification:{...geometry,disableTimers:true,rayBudget:128000}});
    const gl=document.getElementById('cosmos').getContext('webgl2'),ext=gl.getExtension('EXT_disjoint_timer_query_webgl2'),debug=gl.getExtension('WEBGL_debug_renderer_info'),original=gl.drawArrays.bind(gl);let calls=[];
    const complete=()=>{if(gl.getParameter(gl.FRAMEBUFFER_BINDING)){gl.readBuffer(gl.COLOR_ATTACHMENT0);gl.readPixels(0,0,1,1,gl.RGBA,gl.FLOAT,new Float32Array(4));}else gl.readPixels(0,0,1,1,gl.RGBA,gl.UNSIGNED_BYTE,new Uint8Array(4));};
    gl.drawArrays=(...args)=>{complete();const query=ext?gl.createQuery():null;if(query)gl.beginQuery(ext.TIME_ELAPSED_EXT,query);const start=performance.now();original(...args);if(query)gl.endQuery(ext.TIME_ELAPSED_EXT);complete();calls.push({query,ms:performance.now()-start,source:'cpu-completed-readback'});};
    window.measureThermal=async(mode,i)=>{
     caseState.verification.rayBudget=mode==='drag'?128000:256000;caseState.paused=mode!=='drag';caseState.interacting=mode==='drag';if(mode==='drag')caseState.tilt=18+(i%2)*.5;if(mode==='spin')caseState.spin=.65+(i%2)*.01;if(mode==='exposure')caseState.exposure=1+(i%2)*.05;
     calls=[];complete();const before=currentEngine.metrics.geodesicBuilds,start=performance.now();currentEngine.draw({width:1280,height:800,scale:800*.028},0);complete();const endToEndMs=performance.now()-start,builds=currentEngine.metrics.geodesicBuilds-before;
     for(const call of calls)if(call.query){for(let j=0;j<100&&!gl.getQueryParameter(call.query,gl.QUERY_RESULT_AVAILABLE);j++)await new Promise(r=>setTimeout(r,2));if(!gl.getParameter(ext.GPU_DISJOINT_EXT)&&gl.getQueryParameter(call.query,gl.QUERY_RESULT_AVAILABLE)){call.ms=gl.getQueryParameter(call.query,gl.QUERY_RESULT)/1e6;call.source='gpu-query';}gl.deleteQuery(call.query);}
     // A cached, unchanged image intentionally submits no GPU draw. Report
     // zero work instead of inventing a composite or dereferencing an empty list.
     return {traceMs:builds?calls[0].ms:0,compositeMs:calls.at(-1)?.ms??0,endToEndMs,source:calls[0]?.source??'no-gpu-submission',builds,draws:calls.length,rays:currentEngine.metrics.raySamples,quality:currentEngine.metrics.traceQuality};
    };
    return {device:{vendor:debug&&gl.getParameter(debug.UNMASKED_VENDOR_WEBGL),renderer:debug&&gl.getParameter(debug.UNMASKED_RENDERER_WEBGL),timerQueries:!!ext},geometry:{outerRadius:result.computationalRadius,observerDistance:result.observerDistance,skyRadius:result.skyRadius}};
   },geometry);
   if(description.name==='matched-domain')assert.deepEqual(measurement.geometry,geometry);
   pages.push(page);report.variants.push({...description,...measurement,samples:{drag:[],spin:[],static:[],exposure:[]}});
  }
  for(const mode of ['drag','spin','static','exposure']){
   for(let i=0;i<43;i++)for(let order=0;order<pages.length;order++){
    const index=(i+order)%pages.length,value=await pages[index].evaluate(({mode,i})=>measureThermal(mode,i),{mode,i});if(i>=12)report.variants[index].samples[mode].push(value);
   }console.log('MEASURED',mode);
  }
  for(const variant of report.variants){variant.summary={};for(const [mode,samples] of Object.entries(variant.samples))variant.summary[mode]={traceMedian:percentile(samples.map(s=>s.traceMs),.5),traceP95:percentile(samples.map(s=>s.traceMs),.95),compositeMedian:percentile(samples.map(s=>s.compositeMs),.5),compositeP95:percentile(samples.map(s=>s.compositeMs),.95),endToEndMedian:percentile(samples.map(s=>s.endToEndMs),.5),endToEndP95:percentile(samples.map(s=>s.endToEndMs),.95),sources:[...new Set(samples.map(s=>s.source))],actualRays:[...new Set(samples.map(s=>s.rays))],qualities:[...new Set(samples.map(s=>s.quality))],traceBuilds:samples.reduce((sum,s)=>sum+s.builds,0)};}
  for(const variant of report.variants.slice(1))for(const mode of ['drag','spin','static','exposure']){assert.deepEqual(variant.summary[mode].actualRays,report.variants[0].summary[mode].actualRays);assert.deepEqual(variant.summary[mode].qualities,report.variants[0].summary[mode].qualities);}
  report.reduction=Object.fromEntries(report.variants.slice(1).map(v=>[v.name,Object.fromEntries(['drag','spin'].map(mode=>[mode,1-v.summary[mode].traceMedian/report.variants[0].summary[mode].traceMedian]))]));
  assert.deepEqual(report.errors,[]);console.log(JSON.stringify(report.reduction,null,2));
 }finally{fs.writeFileSync(path.join(output,playback?'afterglow-interleaved.json':'performance-interleaved.json'),JSON.stringify(report,null,2)+'\n');await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
