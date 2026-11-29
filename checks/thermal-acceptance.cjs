// Local image/domain acceptance. Fixed-budget timing lives in thermal-performance.cjs.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const playwright=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.env.SIMULATION_BROWSER||'webkit';
assert.ok(['firefox','webkit'].includes(engine),'Use headless Firefox or WebKit');
const base=process.argv[2]||'http://127.0.0.1:8765';
// Preserve earlier acceptance evidence when validating a new local change.
const output=process.env.THERMAL_OUTPUT?path.resolve(process.env.THERMAL_OUTPUT):path.join(__dirname,'../verification/thermal');fs.mkdirSync(output,{recursive:true});
const percentile=(items,f)=>[...items].sort((a,b)=>a-b)[Math.min(items.length-1,Math.floor(items.length*f))];

(async()=>{
 const browser=await playwright[engine].launch({headless:true});
 const report={created:new Date().toISOString(),matrix:[],boundaries:[],convergence:[],errors:[]};
 try{
  const page=await browser.newPage({viewport:{width:800,height:650}});
  page.on('pageerror',e=>report.errors.push(e.message));
  await page.goto(base+'/checks/physical-browser.html');await page.waitForFunction(()=>window.result);
  const device=await page.evaluate(()=>{const gl=document.getElementById('cosmos').getContext('webgl2'),ext=gl.getExtension('WEBGL_debug_renderer_info');return {vendor:ext&&gl.getParameter(ext.UNMASKED_VENDOR_WEBGL),renderer:ext&&gl.getParameter(ext.UNMASKED_RENDERER_WEBGL),timerQuery:!!gl.getExtension('EXT_disjoint_timer_query_webgl2')};});report.device=device;
  // Fix observing event, sky endpoint, spectrum reference, exposure, and budget
  // across adjacent domains; no per-image normalization hides missing emission.
  await page.evaluate(()=>{
   const A=BlackHoleAstrophysics;window.originalAstrophysics=A;
   window.testDomain=null;window.fixedObserver=null;window.fixedReference=null;
   globalThis.BlackHoleAstrophysics={...A,
    model(state){const m=A.model(state,window.testDomain?{computationalRadius:window.testDomain}:{});return window.fixedObserver?{...m,initialObserverDistance:window.fixedObserver,skyRadius:32768}:m;},
    spectralTable(band,t,count){return A.spectralTable(band,window.fixedReference||t,count);}
   };
  });
  const run=async options=>{
   const result=await page.evaluate(o=>runPhysicalCase({...o,verification:{disableTimers:true,...o.verification}}),options);
   assert.equal(result.finite,true,JSON.stringify(result));assert.equal(result.invalidRays,0,JSON.stringify(result));assert.equal(result.unfinishedRays,0,JSON.stringify(result));return result;
  };
  // Playwright transfers typed arrays as binary data. Expanding every float
  // into a separate protocol value needlessly dominates this image sweep.
  const image=()=>page.evaluate(()=>{const v=currentEngine.readback();return {width:v.width,height:v.height,radiance:v.radiance,diagnostic:v.diagnostic};});
  const compare=(lo,hi)=>{
   assert.equal(lo.width,hi.width);assert.equal(lo.height,hi.height);
   const y=(a,i)=>.2126*a[i]+.7152*a[i+1]+.0722*a[i+2];
   let peak=0;for(let i=0;i<hi.radiance.length;i+=4)peak=Math.max(peak,y(hi.radiance,i));const errors=[],allErrors=[],transmission=[];
   // Edge-on foreground can be dimmer than 1e-30 in the optical band. A
   // normalization floor would hide its relative error. For an all-zero
   // reference, only an identically dark candidate can pass.
   for(let i=0;i<lo.radiance.length;i+=4){const l=y(lo.radiance,i),h=y(hi.radiance,i),err=peak>0?Math.abs(l-h)/peak:l===0?0:Infinity;
    // The union of optical-depth masks defines the disk region. Residual
    // transmission is checked independently for rays reaching either sky image.
    allErrors.push(err);if(lo.diagnostic[i+3]>1e-8||hi.diagnostic[i+3]>1e-8)errors.push(err);
    if(hi.diagnostic[i]===1||lo.diagnostic[i]===1)transmission.push(Math.abs(lo.radiance[i+3]-hi.radiance[i+3]));
   }
   const selected=errors.length?errors:allErrors;return {referencePeak:peak,mean:selected.reduce((a,b)=>a+b,0)/selected.length,p99:percentile(selected,.99),backgroundMean:transmission.length?transmission.reduce((a,b)=>a+b,0)/transmission.length:0,backgroundP99:transmission.length?percentile(transmission,.99):0,maskPixels:errors.length,transmissionPixels:transmission.length};
  };
  await page.evaluate(()=>{fixedObserver=8192;fixedReference=25000;});
  const chosen=await page.evaluate(()=>BlackHoleAstrophysics.domain.selectedRadius),reference=2*chosen;
  const spins=[-.9,0,.65,.998];
  const configs=spins.flatMap(spin=>[0,.1,.25,.5,-.5,8,18,78,-18].map(tilt=>({scene:'quasar',model:'kerr',spin,tilt,density:32000,observer:'static'})));
  for(const tilt of [0,8])configs.push({scene:'quasar',model:'kerr',spin:.65,tilt,density:32000,observer:'infall'});
  // Compare the production domain directly with a strictly larger one. Keep
  // the original 1024/2048 comparison for the failed, exactly edge-on case.
  // One trace program serves every view of a fixed domain. Retain only one
  // spin's compact float buffers between radii, rather than creating a fresh
  // set of GPU programs and textures for each adjacent pair of views.
  const passes=c=>c.mean<.01&&c.p99<.03&&c.backgroundMean<.01&&c.backgroundP99<.03;
  for(const spin of spins){
   const previousViews=new Map();
   for(const radius of [1024,2048,4096,chosen,reference]){
    await page.evaluate(r=>testDomain=r,radius);
    const views=configs.filter(c=>c.spin===spin&&(c.tilt===0||radius>=chosen));
    for(const [i,config] of views.entries()){
     const result=await run({...config,reuse:i>0,verification:{skyEnabled:false}}),current=await image();
     assert.equal(result.computationalRadius,radius);assert.equal(result.observerDistance,8192);assert.equal(result.skyRadius,32768);
     report.boundaries.push({radius,...config,emissionOnly:true,...result});
     const previous=previousViews.get(config);
     if(previous)report.convergence.push({radius,previousRadius:previous.radius,...config,...compare(previous,current)});
     previousViews.set(config,{radius,...current});
    }
   }
  }
  report.selectedRadius=chosen;report.referenceRadius=reference;
  const comparison=report.convergence.filter(c=>c.radius===reference);
  report.domainConverged=comparison.length===configs.length&&comparison.every(passes);
  console.log('DOMAIN',chosen,reference,'cases',comparison.length,'mean',Math.max(...comparison.map(c=>c.mean)),'p99',Math.max(...comparison.map(c=>c.p99)),'pass',report.domainConverged);
  assert.ok(report.domainConverged,JSON.stringify(comparison.filter(c=>!passes(c))));
  await page.evaluate(r=>{testDomain=r;fixedObserver=null;fixedReference=25000;},chosen);
  for(const [i,config] of configs.filter(c=>c.observer==='static'&&[0,8,18,78,-18].includes(c.tilt)).entries()){const result=await run({...config,reuse:i>0});report.matrix.push({...config,...result});
   await page.locator('#cosmos').screenshot({path:path.join(output,`spin-${config.spin}-tilt-${config.tilt}.png`)});
  }
  await page.evaluate(()=>fixedReference=null);
  report.stepperOracle=[];
  for(const options of [{scene:'quasar',tilt:18,density:16000},{scene:'extreme',tilt:18,density:16000},{scene:'quasar',tilt:0,density:16000},{scene:'isolated',observer:'infall',viewZoom:12,density:4096}]){
   const fsal=await run(options),first=await image(),unseeded=await run({...options,verification:{forceUnseededBS:true}}),second=await image(),error=compare(first,second);
   report.stepperOracle.push({options,fsal,unseeded,error});assert.ok(error.mean<1e-5&&error.p99<1e-4,'FSAL differs from independent unseeded steps');
  }
  // A full unpolarized matrix transfer is an independent production-path oracle
  // for the scalar kernel. This test switch is not accepted by product config.
  const scalar=await run({scene:'quasar',tilt:18,density:16000});const scalarImage=await image();
  const full=await run({scene:'quasar',tilt:18,density:16000,verification:{forceFullThermal:true}});const fullImage=await image();
  report.scalar={metrics:scalar,fullMetrics:full,error:compare(scalarImage,fullImage)};
  assert.ok(report.scalar.error.mean<1e-5&&report.scalar.error.p99<1e-4,'scalar / full transfer differs');
  report.convergenceChecks=[];
  for(const tilt of [0,18]){
   await run({scene:'quasar',tilt,density:16000});const reference=await image();
   for(const options of [{verification:{mediumStep:.225}},{verification:{tolerance:1e-5}},{verification:{initialStep:.8}},{density:32000}]){
    const result=await run({scene:'quasar',tilt,density:16000,...options});let sampled=await image();
    if(options.density){
     // Integrate the finer pixel areas into the coarser cells, accounting for
     // noninteger dimension ratios instead of matching different pixel centers.
     const fine=sampled,resampled={...reference,radiance:[]};
     for(let y=0;y<reference.height;y++)for(let x=0;x<reference.width;x++){
      const x0=x*fine.width/reference.width,x1=(x+1)*fine.width/reference.width,y0=y*fine.height/reference.height,y1=(y+1)*fine.height/reference.height,rgba=[0,0,0,0],area=(x1-x0)*(y1-y0);
      for(let fy=Math.floor(y0);fy<Math.ceil(y1);fy++)for(let fx=Math.floor(x0);fx<Math.ceil(x1);fx++){
       const weight=(Math.min(x1,fx+1)-Math.max(x0,fx))*(Math.min(y1,fy+1)-Math.max(y0,fy))/area;
       for(let k=0;k<4;k++)rgba[k]+=fine.radiance[(fy*fine.width+fx)*4+k]*weight;
      }resampled.radiance.push(...rgba);
     }sampled=resampled;
    }
    report.convergenceChecks.push({tilt,options,result,error:compare(reference,sampled)});
   }
  }
  assert.deepEqual(report.errors,[]);await page.close();
 }finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n');await browser.close();}
 console.log(JSON.stringify({selectedRadius:report.selectedRadius,domainConverged:report.domainConverged,device:report.device},null,2));
})().catch(e=>{console.error(e);process.exitCode=1;});
