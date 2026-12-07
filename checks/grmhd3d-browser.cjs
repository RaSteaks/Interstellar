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
  for(const radius of smoke?[40]:[40,15,6,3,2.01,1.99,.7]){
   const captured=await gpu.evaluate(async radius=>{
    const result=await runPhysicalCase({scene:'grmhd3d',reuse:radius!==40,observer:'infall',look:'center',flightRadius:radius,flightLens:40,density:4096});
    return {result,png:document.getElementById('cosmos').toDataURL('image/png')};
   },radius);
   const result=captured.result;report.gpu.push({radius,...result});assert.equal(result.dataStatus,'ready');assert.equal(result.fluid,'grmhd3d');assert.equal(result.continuationStatus,'finite-3d');
   assert.equal(result.finite,true);assert.equal(result.invalidRays,0);assert.equal(result.unfinishedRays,0);assert.equal(result.waitingForData,false);assert.ok(result.light>0);assert.ok(result.polarizationError<1e-5);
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
   for(const forceTransportODE of [false,true]){
    for(const [i,radius] of radii.entries()){
     const metrics=await runPhysicalCase({scene:'grmhd3d',observer:'infall',look:'center',flightRadius:radius,flightLens:40,density:1024,reuse:i>0,verification:{progressiveSamples:1,rayBudget:1024,forceTransportODE}});
     const image=currentEngine.readback(),status={mode:metrics.screenTransport,invalid:metrics.invalidRays,unfinished:metrics.unfinishedRays,light:metrics.light,dataStatus:metrics.dataStatus};
     if(!forceTransportODE){reference.push({image,status});continue;}
     const first=reference[i].image;
     const compare=name=>{
      let norm=0,difference=0,maximum=0;
      for(let j=0;j<first[name].length;j++){
       if(name==='radiance'&&j%4===3)continue;
       norm+=Math.abs(first[name][j]);const delta=Math.abs(first[name][j]-image[name][j]);difference+=delta;maximum=Math.max(maximum,delta);
      }
      return {norm,difference,relative:difference/Math.max(norm,1e-30),maximum};
     };
     results.push({radius,analytic:reference[i].status,numerical:status,radiance:compare('radiance'),stokes:compare('stokes')});
    }
   }
   return results;
  });
  for(const result of report.screen){
   assert.equal(result.analytic.mode,'schwarzschild-plane');assert.equal(result.numerical.mode,'connection-ode');
   for(const mode of [result.analytic,result.numerical]){assert.equal(mode.invalid,0);assert.equal(mode.unfinished,0);}
   assert.ok(result.radiance.norm>0&&result.stokes.norm>0);
   // The ODE has finite transport and geodesic tolerances; this compares the
   // physical screen/Stokes result, including the emitter's gauge projection.
   assert.ok(result.radiance.relative<1e-4,JSON.stringify(result));assert.ok(result.stokes.relative<1e-4,JSON.stringify(result));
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
  await page.waitForFunction(()=>{const s=observationTools.get_observation.execute({});return s.flight.r<2&&s.render.dataStatus==='ready'&&s.render.progressiveSamples===4&&!s.render.volumeGpuBusy;},null,{timeout:90000});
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
