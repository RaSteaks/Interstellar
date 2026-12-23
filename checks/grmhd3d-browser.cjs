// Actual native history + production WebGL2 and UI in isolated headless engines.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const playwright=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.env.SIMULATION_BROWSER||'webkit';assert.ok(['firefox','webkit'].includes(engine));
const base=process.argv[2]||'http://127.0.0.1:18786';
const smoke=process.argv.includes('--smoke'),fixture=process.env.GRMHD3D_FIXTURE;
const output=path.join(__dirname,'../verification/grmhd3d/browser',engine);fs.mkdirSync(output,{recursive:true});

(async()=>{
 const browser=await playwright[engine].launch({headless:true}),context=await browser.newContext({viewport:{width:1280,height:800},reducedMotion:'reduce'});
 const report={browser:engine,version:browser.version(),smoke,fixture:fixture||null,gpu:[],ui:[],errors:[],console:[]};let active;
 const attach=page=>{active=page;page.on('pageerror',error=>report.errors.push(error.message));page.on('console',message=>report.console.push({type:message.type(),text:message.text()}));};
 await context.tracing.start({screenshots:true,snapshots:true});
 if(fixture)await context.route('**/dist/data/grmhd3d*',route=>{
  const name=new URL(route.request().url()).pathname.split('/').pop();return route.fulfill({path:path.join(fixture,name),contentType:name.endsWith('.json')?'application/json':'application/gzip'});
 });
 try{
  const limited=await context.newPage();attach(limited);
  await limited.addInitScript(()=>{
   const getParameter=WebGL2RenderingContext.prototype.getParameter;
   WebGL2RenderingContext.prototype.getParameter=function(parameter){return parameter===this.MAX_ARRAY_TEXTURE_LAYERS?256:getParameter.call(this,parameter);};
  });
  const nativeRequests=[];
  const observeRequest=request=>{if(request.url().includes('/dist/data/grmhd3d'))nativeRequests.push(new URL(request.url()).pathname);};
  context.on('request',observeRequest);
  await limited.goto(base+'/dist/');await limited.locator('.control-toggle').click();
  await limited.locator('#scene-choice').selectOption('grmhd3d');
  await limited.waitForFunction(()=>document.getElementById('status').textContent.includes('256 层'));
  context.off('request',observeRequest);
  assert.deepEqual(nativeRequests,['/dist/data/grmhd3d.json'],'Unsupported GPU downloaded volume chunks');
  const capacityMessage=await limited.locator('#status').textContent();
  assert.match(capacityMessage,/需要 \d+ 层纹理/);
  await limited.locator('.control-toggle').click();
  await limited.waitForFunction(()=>!document.querySelector('#flight-status').hidden&&document.querySelector('#flight-status').textContent.includes('256 层'));
  assert.equal(await limited.locator('#flight-status').textContent(),capacityMessage);
  report.ui.push({case:'unsupported GPU reads only the manifest and explains its array texture limit',capacityMessage,nativeRequests});
  await limited.screenshot({path:path.join(output,'native-layer-limit.png')});await limited.close();
  const gpu=await context.newPage();attach(gpu);await gpu.goto(base+'/checks/physical-browser.html');await gpu.waitForFunction(()=>window.result);
  let previous;
  for(const radius of smoke?[40]:[40,15,6,3,2.01,1.99,.7]){
   const captured=await gpu.evaluate(async radius=>{
    const result=await runPhysicalCase({scene:'grmhd3d',reuse:radius!==40,observer:'infall',look:'center',flightRadius:radius,flightLens:40,density:4096});
    return {result,diagnostic:currentEngine.readback().diagnostic,png:document.getElementById('cosmos').toDataURL('image/png')};
   },radius);
   const result=captured.result;report.gpu.push({radius,...result});assert.equal(result.dataStatus,'ready');assert.equal(result.fluid,'grmhd3d');assert.equal(result.continuationStatus,'finite-3d');
   assert.equal(result.finite,true);assert.equal(result.invalidRays,0);assert.equal(result.unfinishedRays,0);assert.equal(result.waitingForData,false);assert.ok(result.light>0);assert.ok(result.polarizationError<1e-5);
   // A timed-out draw can leave a tile of valid-looking diagnostics from
   // the previous observer. Check the actual samples, including error and
   // optical depth, so even an entirely dark region reveals stale writes.
   const data=captured.diagnostic;
   assert.equal(data.length,result.raySamples*4);
   if(previous){
    let unchanged=0;
    for(let i=0;i<data.length;i+=4){
     const same=data[i]===previous[i]&&data[i+1]===previous[i+1]&&data[i+2]===previous[i+2]&&data[i+3]===previous[i+3];
     unchanged=same?unchanged+1:0;
     assert.ok(unchanged<16,`Stale 3D diagnostic strip at r=${radius}, pixel ${i/4}`);
    }
   }
   previous=data;
   fs.writeFileSync(path.join(output,`native-r${radius}.png`),Buffer.from(captured.png.split(',')[1],'base64'));console.log('3D GPU PASS',radius,result.light);
  }
  const evolution=await gpu.evaluate(async()=>{
   await runPhysicalCase({scene:'grmhd3d',reuse:true,observer:'static',time:0,density:4096});const first=currentEngine.readback();caseState.time=4;currentEngine.draw({width:640,height:400,scale:400*.028},0);const later=currentEngine.readback();
   let norm=0,difference=0;for(let i=0;i<first.radiance.length;i++)if(i%4!==3){norm+=Math.abs(first.radiance[i]);difference+=Math.abs(first.radiance[i]-later.radiance[i]);}
   return {norm,difference,relative:difference/norm};
  });assert.ok(evolution.norm>0&&evolution.relative>.001);report.evolution=evolution;
  // Full acceptance includes the independent connection-ODE screen oracle.
  report.screen=smoke?[]:await gpu.evaluate(async()=>{
   // Reuse each transport program and its 3D textures across the three
   // observer events. Retain only the small readbacks for the comparison.
   const radii=[15,3,1.5],reference=[],results=[];
   for(const variant of [{},{forceTransportODE:true},{forceSingleVolumePass:true}]){
    for(const [i,radius] of radii.entries()){
     const metrics=await runPhysicalCase({scene:'grmhd3d',observer:'infall',look:'center',flightRadius:radius,flightLens:40,density:1024,reuse:i>0,verification:{progressiveSamples:1,rayBudget:1024,...variant}});
     const image=currentEngine.readback(),status={mode:metrics.screenTransport,invalid:metrics.invalidRays,unfinished:metrics.unfinishedRays,light:metrics.light,dataStatus:metrics.dataStatus};
     if(!variant.forceTransportODE&&!variant.forceSingleVolumePass){reference.push({image,status});continue;}
     const first=reference[i].image;
     const compare=name=>{
      let norm=0,difference=0,maximum=0;
      for(let j=0;j<first[name].length;j++){
       if(name==='radiance'&&j%4===3)continue;
       norm+=Math.abs(first[name][j]);const delta=Math.abs(first[name][j]-image[name][j]);difference+=delta;maximum=Math.max(maximum,delta);
      }
      return {norm,difference,relative:difference/Math.max(norm,1e-30),maximum};
     };
     if(variant.forceSingleVolumePass){
      // The connection oracle also uses transform feedback. Check against
      // uninterrupted rays separately so a shared state-copy bug cannot pass.
      let changedStatus=0;
      for(let j=0;j<image.diagnostic.length;j+=4)if(first.diagnostic[j]!==image.diagnostic[j])changedStatus++;
      results[i].continuous={status,changedStatus,radiance:compare('radiance'),stokes:compare('stokes')};
     }else results.push({radius,analytic:reference[i].status,numerical:status,radiance:compare('radiance'),stokes:compare('stokes')});
    }
   }
   return results;
  });
  for(const result of report.screen){
   assert.equal(result.analytic.mode,'schwarzschild-plane');assert.equal(result.numerical.mode,'connection-ode');
   for(const mode of [result.analytic,result.numerical,result.continuous.status]){assert.equal(mode.invalid,0);assert.equal(mode.unfinished,0);}
   assert.equal(result.continuous.changedStatus,0);
   assert.ok(result.continuous.radiance.relative<1e-5&&result.continuous.stokes.relative<1e-5,JSON.stringify(result));
   assert.ok(result.radiance.norm>0&&result.stokes.norm>0);
   // The ODE has finite transport and geodesic tolerances; this compares the
   // physical screen/Stokes result, including the emitter's gauge projection.
   assert.ok(result.radiance.relative<1e-4,JSON.stringify(result));assert.ok(result.stokes.relative<1e-4,JSON.stringify(result));
  }
  // Leave one ray buffer unallocated, including the case where the first
  // one already succeeded. The same context and engine must recover on reset.
  report.allocationRetries=[];
  if(!smoke)for(const failAt of [1,2]){
   const retry=await gpu.evaluate(async failAt=>{
    const gl=document.getElementById('cosmos').getContext('webgl2'),original=gl.bufferData;
    const options={scene:'grmhd3d',observer:'infall',look:'center',flightRadius:15,flightLens:40,verification:{rayBudget:1024,disableTimers:true}};
    let count=0,failed;
    gl.bufferData=function(target,size,usage){
     // Invalid storage size produces a real GL error without exhausting VRAM.
     if(target===gl.ARRAY_BUFFER&&usage===gl.DYNAMIC_COPY&&++count===failAt)return original.call(this,target,-1,usage);
     return original.apply(this,arguments);
    };
    try{failed=await runPhysicalCase(options);}
    finally{gl.bufferData=original;}
    const engine=currentEngine;
    engine.resetSimulation();
    const recovered=await runPhysicalCase({...options,reuse:true});
    return {failAt,failed:failed.dataStatus,recovered:recovered.dataStatus,same:currentEngine===engine,
     light:recovered.light,finite:recovered.finite,invalid:recovered.invalidRays,unfinished:recovered.unfinishedRays,
     lost:gl.isContextLost(),error:gl.getError()};
   },failAt);
   report.allocationRetries.push(retry);
   assert.equal(retry.failed,'error');assert.equal(retry.recovered,'ready');
   assert.ok(retry.same&&!retry.lost&&retry.error===0&&retry.finite&&retry.light>0,JSON.stringify(retry));
   assert.equal(retry.invalid+retry.unfinished,0);
  }
  if(!smoke){
   // Share a pending decode, cancel one consumer, then exercise both sides
   // of the texture grace period without delaying the suite by 15 seconds.
   report.volumeLifetime=await gpu.evaluate(async()=>{
    const options={scene:'grmhd3d',verification:{rayBudget:1024,volumeGraceMs:100}};
    const independent=BlackHolePlasma.loadSimulation('grmhd3d');
    const first=runPhysicalCase(options);
    const engine=currentEngine;
    const switchTo=scene=>{
     Object.assign(caseState,BlackHoleAstrophysics.scenes[scene],{scene});
     engine.draw({width:640,height:400,scale:11.2});
     return engine.metrics.dataStatus;
    };
    const cancelled=switchTo('isolated');
    const shared=(await independent).fields.length;
    BlackHolePlasma.releaseSimulation('grmhd3d');
    await first;
    const afterPeer=engine.metrics.dataStatus;
    const result=await runPhysicalCase({...options,reuse:true});
    const cpu=engine.metrics.historyCpuBytes;
    switchTo('isolated');
    const reused=switchTo('grmhd3d');
    switchTo('isolated');
    const before=engine.metrics.registeredTextures;
    await new Promise(resolve=>setTimeout(resolve,250));
    return {cancelled,shared,afterPeer,reloaded:result.dataStatus,cpu,
     reused,released:engine.metrics.dataStatus,freed:before-engine.metrics.registeredTextures,bytes:engine.metrics.solverTextureBytes};
   });
   assert.deepEqual(report.volumeLifetime,{cancelled:'idle',shared:3,afterPeer:'idle',reloaded:'ready',cpu:0,reused:'ready',released:'idle',freed:3,bytes:0});
  }
  const old=await gpu.evaluate(()=>runPhysicalCase({scene:'m87',observer:'static',density:4096}));assert.equal(old.dataStatus,'ready');assert.equal(old.finite,true);assert.equal(old.invalidRays,0);assert.equal(old.unfinishedRays,0);report.legacy=old;await gpu.close();
  if(smoke){report.passed=true;console.log('PASS: native 3D smoke, actual time evolution and legacy 2D loading.');return;}

  const page=await context.newPage();attach(page);await page.addInitScript(()=>{
   window.observationTools={};Object.defineProperty(document,'modelContext',{configurable:true,value:{registerTool(tool){observationTools[tool.name]=tool;}}});
  });
  await page.goto(base+'/dist/');await page.waitForFunction(()=>window.observationTools?.get_observation);
  const observe=()=>page.evaluate(()=>observationTools.get_observation.execute({}));
  const configure=options=>page.evaluate(options=>observationTools.configure_observation.execute(options),options);
  await configure({paused:true,density:16000});await page.locator('.control-toggle').click();await page.locator('#scene-choice').selectOption('grmhd3d');
  await page.waitForFunction(()=>observationTools.get_observation.execute({}).render.dataStatus==='ready',null,{timeout:90000});
  let state=await observe();assert.equal(state.model,'schwarzschild');assert.equal(state.band,'radio');assert.equal(state.render.continuationStatus,'finite-3d');assert.equal(state.render.cacheSlots,0);
  assert.equal(await page.locator('#restore-preset').textContent(),'重置三维场景');assert.equal(await page.locator('[data-model="kerr"]').isEnabled(),false);
  await page.locator('#solver-group > summary').click();assert.match(await page.locator('#solver-grid').textContent(),/96 × 64 × 32/);assert.match(await page.locator('#solver-rate').textContent(),/独立原生求解器/);
  await page.screenshot({path:path.join(output,'native-data-controls.png')});report.ui.push({case:'actual grid, finite source, metric and band locks',passed:true});
  // A volume tier must change the real grid. A different global budget in
  // the same tier must preserve the four completed samples and their cache.
  const grids=[];
  for(const density of [32000,128000,160000,256000,384000]){
   await configure({density});
   await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
   await page.waitForFunction(()=>{
    const r=observationTools.get_observation.execute({}).render;
    return r.progressiveSamples===4&&r.diagnosticCurrent&&!r.diagnosticPending&&!r.volumeGpuBusy&&document.querySelector('#flight-status').hidden;
   },null,{timeout:90000});
   const measured=await observe(),r=measured.render;
   assert.equal(measured.density,density);assert.equal(r.invalidRays,0);assert.equal(r.unfinishedRays,0);
   assert.equal(measured.samples.actual,r.traceWidth*r.traceHeight);
   assert.ok(measured.samples.actual>0&&measured.samples.actual<=64000);
   grids.push({density,rays:measured.samples.actual,builds:r.geodesicBuilds});
  }
  assert.ok(grids[0].rays<grids[1].rays&&grids[1].rays<grids[3].rays&&grids[3].rays<grids[4].rays,JSON.stringify(grids));
  assert.equal(grids[1].rays,grids[2].rays);assert.equal(grids[1].builds,grids[2].builds);
  report.ui.push({case:'native tiers change the actual grid and preserve equivalent settled samples',grids,passed:true});
  await configure({density:16000});
  const rejected=await page.evaluate(()=>{const before=observationTools.get_observation.execute({});try{observationTools.configure_observation.execute({model:'kerr',spin:.5});return {accepted:true};}catch(error){return {message:error.message,before,after:observationTools.get_observation.execute({})};}});
  assert.ok(rejected.message);assert.equal(rejected.before.model,rejected.after.model);assert.equal(rejected.before.spin,rejected.after.spin);
  // A restored context must upload its own volume textures without errors
  // left over from disposing of handles that belonged to the lost context.
  const canSimulateLoss=await page.evaluate(()=>{
   const ext=document.getElementById('cosmos').getContext('webgl2').getExtension('WEBGL_lose_context');
   if(!ext)return false;
   window.lostContextExtension=ext;ext.loseContext();return true;
  });
  if(canSimulateLoss){
   await page.waitForFunction(()=>document.getElementById('status').textContent.includes('等待恢复'));
   await page.evaluate(()=>window.lostContextExtension.restoreContext());
   await page.waitForFunction(()=>!document.getElementById('cosmos').getContext('webgl2').isContextLost());
   await page.waitForFunction(()=>{const r=observationTools.get_observation.execute({}).render;return r.dataStatus==='ready'&&r.diagnosticCurrent;},null,{timeout:90000});
   assert.equal((await observe()).render.dataError,null);
   report.ui.push({case:'restored WebGL context reloads the validated 3D history',passed:true});
  }
  await page.setViewportSize({width:390,height:844});await page.locator('#restore-preset').click();assert.equal((await observe()).scene,'grmhd3d');
  assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth),390);await page.screenshot({path:path.join(output,'mobile-data-controls.png')});
  await page.emulateMedia({reducedMotion:'no-preference'});
  // WebKit dispatches the media-query change after the emulation command.
  // Wait for the application's actual capability state before starting motion.
  await page.waitForFunction(()=>!document.getElementById('fall').disabled);
  await configure({zoom:6,density:64000});
  await page.waitForFunction(()=>{const s=observationTools.get_observation.execute({});return s.flight.r<2&&s.render.dataStatus==='ready'&&s.render.progressiveSamples===4&&!s.render.volumeGpuBusy&&s.render.diagnosticCurrent;},null,{timeout:90000});
  const closeView=(await observe()).render;
  assert.equal(closeView.invalidRays,0);assert.equal(closeView.unfinishedRays,0);
  assert.equal(await page.evaluate(()=>document.getElementById('cosmos').getContext('webgl2').isContextLost()),false);
  await page.screenshot({path:path.join(output,'native-dense-zoom.png')});report.ui.push({case:'eased dense-volume zoom settles with actual 3D history and a live WebGL context',passed:true});
  await configure({zoom:1,density:16000});await page.waitForFunction(()=>observationTools.get_observation.execute({}).flight.r===40);
  await configure({falling:true,paused:false});await page.waitForFunction(()=>observationTools.get_observation.execute({}).flight.r<39.95);await configure({paused:true});
  const frozen=await observe();await page.waitForTimeout(250);assert.deepEqual((await observe()).flight,frozen.flight);report.ui.push({case:'native-field journey and pause',passed:true});
  await page.locator('#restore-preset').click();await configure({falling:false,paused:true,look:'center',zoom:3,density:64000});await page.setViewportSize({width:1280,height:800});
  await page.waitForFunction(()=>observationTools.get_observation.execute({}).render.progressiveSamples===4,null,{timeout:90000});
  await page.locator('.control-toggle').click();await page.waitForFunction(()=>getComputedStyle(document.getElementById('cosmos')).translate==='none');await page.screenshot({path:path.join(output,'native-realtime.png')});
  assert.equal(await page.locator('video').count(),0);assert.equal(report.errors.length,0,JSON.stringify(report.errors));report.passed=true;console.log('PASS: real native 3D history, GPU exterior/interior transfer, temporal evolution, legacy field loading, finite-history controls and narrow layout.');
 }catch(error){report.failure=error.stack;process.exitCode=1;if(active&&!active.isClosed())await active.screenshot({path:path.join(output,'failure.png')}).catch(()=>{});console.error(error);}
 finally{fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2));await context.tracing.stop({path:path.join(output,'trace.zip')});await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
