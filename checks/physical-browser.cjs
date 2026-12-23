// Run against a root HTTP server; Playwright is a verification dependency only.
// PLAYWRIGHT_MODULE may point at the host's bundled package without installing
// anything into the static website. All output stays outside dist.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const playwright=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.env.SIMULATION_BROWSER||'webkit';
assert.ok(['firefox','webkit'].includes(engine),'Use headless Firefox or WebKit');
const base=process.argv[2]||'http://127.0.0.1:8765';
const output=path.join(__dirname,'../verification/physical');fs.mkdirSync(output,{recursive:true});

(async()=>{
 const browser=await playwright[engine].launch({headless:true});
 const report={browser:engine,version:browser.version(),gpu:[],ui:[],coefficientProbe:null,errors:[]};
 try {
  const gpu=await browser.newPage({viewport:{width:800,height:650}});
  gpu.on('pageerror',e=>report.errors.push(e.message));
  await gpu.goto(base+'/checks/physical-browser.html');await gpu.waitForFunction(()=>window.result);
  for(const options of [
   {scene:'afterglow',observer:'infall'},{scene:'afterglow',spin:.998,observer:'infall',verification:{rayBudget:16384,mediumStep:.225}},
   {scene:'quasar'},{scene:'stellar'},{scene:'stellar',display:'linear'},{scene:'plunge',band:'bolometric',display:'linear'},{scene:'quasar',band:'radio',display:'linear'},{scene:'m87',display:'linear'},{scene:'sgrA',display:'circular'},{scene:'jet'},
   {scene:'retrograde'},{scene:'extreme'},{scene:'charged'},{scene:'charged',model:'reissner',spin:0,charge:.8},{scene:'quasar',model:'schwarzschild',spin:0},{scene:'isolated'},
   {scene:'quasar',observer:'infall',viewZoom:12},{scene:'isolated',observer:'infall',viewZoom:12},{scene:'hotspot',time:8}
  ]) {
   const result=await gpu.evaluate(o=>runPhysicalCase(o),options);
   assert.equal(result.finite,true);assert.equal(result.unfinishedRays,0);assert.equal(result.invalidRays,0);
   assert.ok(result.stokesIntensityError<2e-5,JSON.stringify({options,stokesIntensityError:result.stokesIntensityError}));
   assert.ok(result.light>0);assert.ok(result.polarizationError<1e-5);assert.equal(result.horizonFade,0);
   if(['m87','sgrA','jet'].includes(options.scene)){assert.equal(result.dataStatus,'ready');assert.ok(result.polarizationMaximum>.01);}
   if(options.viewZoom===12)assert.ok(result.observerDistance<(await gpu.evaluate(()=>BlackHoleAstrophysics.model(caseState))).horizon);
   report.gpu.push(result);console.log('GPU PASS',options.scene,options.viewZoom||1,result.raySamples);
  }
  // Use untonemapped Stokes I without stars. The foreground and both arcs
  // must be lit by the disc itself, separated by two dark regions.
  const afterglow=await gpu.evaluate(async()=>{
   const options={scene:'afterglow',observer:'infall',verification:{skyEnabled:false,rayBudget:16384}};
   const loaded=await runPhysicalCase(options);
   if(loaded.turbulenceStatus!=='ready')throw Error('The optical disk is missing its native MRI samples');
   const image=currentEngine.readback(),w=image.width,h=image.height;
   const column=Array.from({length:h},(_,y)=>image.stokes[(y*w+Math.floor(w/2))*4]);
   const peak=(low,high)=>Math.max(...column.slice(Math.round(h*low),Math.round(h*high)));
   const difference=other=>{
    let flux=0,delta=0;
    for(let i=0;i<image.stokes.length;i+=4){
     flux+=image.stokes[i];delta+=Math.abs(image.stokes[i]-other.stokes[i]);
    }
    return delta/flux;
   };
   caseState.time=2;
   currentEngine.draw({width:640,height:400,scale:400*.028},0);
   const change=difference(currentEngine.readback());
   await runPhysicalCase({...options,verification:{...options.verification,forceFullThermal:true}});
   return {lower:peak(0,.32),foreground:peak(.4,.52),upper:peak(.68,1),gap:Math.max(peak(.34,.38),peak(.55,.6)),change,scalarError:difference(currentEngine.readback())};
  });
  assert.ok(Math.min(afterglow.lower,afterglow.foreground,afterglow.upper)>afterglow.gap+.001,JSON.stringify(afterglow));
  assert.ok(afterglow.change>.01&&afterglow.scalarError<.001,JSON.stringify(afterglow));
  report.afterglow=afterglow;
  // Inspect the final colour buffer separately from the physical readings.
  // The bright arc switches sides across the disk plane, while both arcs
  // and the diagonal foreground must remain visible even exactly edge-on.
  report.afterglowDisplay=await gpu.evaluate(async()=>{
   await runPhysicalCase({scene:'afterglow',observer:'infall',galaxy:false,verification:{displayEnhancements:true,deferSky:true,rayBudget:16384}});
   const gl=document.getElementById('cosmos').getContext('webgl2');
   const size={width:640,height:400,scale:400*.028},pixels=new Uint8Array(size.width*size.height*4);
   const sample=(x,start,end)=>{
    let total=0,moment=0,peak=0;
    for(let y=start;y<end;y++){
     const i=4*(y*size.width+x),value=.3*pixels[i]+.6*pixels[i+1]+.1*pixels[i+2];
     total+=value;moment+=value*y;peak=Math.max(peak,value);
    }
    return {total,peak,centre:moment/total};
   };
   return [-4,0,4].map(tilt=>{
    caseState.tilt=tilt;currentEngine.draw(size,0);
    gl.readPixels(0,0,size.width,size.height,gl.RGBA,gl.UNSIGNED_BYTE,pixels);
    return {tilt,lower:sample(320,25,112).total,upper:sample(320,288,375).total,
     foreground:sample(320,160,240).peak,shadow:tilt<0?sample(320,140,155).peak:sample(320,245,260).peak,
     rise:sample(500,100,300).centre-sample(140,100,300).centre};
   });
  });
  for(const view of report.afterglowDisplay){
   assert.ok(view.foreground>100&&view.shadow<40&&view.rise>20,JSON.stringify(view));
   assert.ok(Math.min(view.upper,view.lower)>500,JSON.stringify(view));
   if(view.tilt)assert.ok((view.upper-view.lower)*view.tilt>0,JSON.stringify(view));
  }
  // Verify both kinds of background: light on escaped rays, and the
  // separate optical reference in otherwise dark non-visible bands.
  report.galaxy=[];
  for(const scene of ['afterglow','quasar','isolated','stellar','m87']){
   const comparison=await gpu.evaluate(async scene=>{
    const size={width:640,height:400,scale:400*.028};
    await runPhysicalCase({scene,observer:'infall',verification:{deferSky:true,rayBudget:16384}});
    const gl=document.getElementById('cosmos').getContext('webgl2');
    const pixels=enabled=>{
     caseState.galaxy=enabled;currentEngine.draw(size,0);
     const data=new Uint8Array(size.width*size.height*4);
     gl.bindFramebuffer(gl.FRAMEBUFFER,null);
     gl.readPixels(0,0,size.width,size.height,gl.RGBA,gl.UNSIGNED_BYTE,data);
     return data;
    };
    const before=currentEngine.metrics.geodesicBuilds,raw=currentEngine.readback();
    const dark=pixels(false),lit=pixels(true),restored=currentEngine.readback();
    let changed=0;
    for(let i=0;i<lit.length;i+=4)if(lit[i]+lit[i+1]+lit[i+2]>dark[i]+dark[i+1]+dark[i+2]+9)changed++;
    return {scene,changed,retraces:currentEngine.metrics.geodesicBuilds-before,
     unchanged:['radiance','stokes'].every(k=>raw[k].every((value,i)=>value===restored[k][i])),glError:gl.getError()};
   },scene);
   assert.ok(comparison.changed>25&&comparison.retraces===0&&comparison.unchanged&&comparison.glError===0,JSON.stringify(comparison));
   report.galaxy.push(comparison);
  }
  const frequency=await gpu.evaluate(()=>probeSkyFrequency());
  for(const c of frequency.cases){
   assert.ok(c.direct.value>60);assert.equal(c.progressive.samples,4);assert.ok(c.refined.refined>0);
   for(const sample of [c.single,c.progressive,c.refined]){assert.equal(sample.error,0);assert.ok(Math.abs(c.direct.value-sample.value)<=2,JSON.stringify(c));}
  }
  assert.ok(frequency.interior[0].energy<0&&frequency.interior[0].energy>-.01);assert.equal(frequency.interior[0].deferred.value,0);
  assert.ok(frequency.interior[1].energy>0&&frequency.interior[1].direct.value>0,JSON.stringify(frequency.interior));
  for(const i of frequency.interior){assert.equal(i.deferred.error,0);assert.ok(Math.abs(i.direct.value-i.deferred.value)<=2,JSON.stringify(i));}
  const low=frequency.lowEnergy;assert.ok(low.energy>0&&low.energy<.04&&low.direct.value>50&&low.direct.value<230,JSON.stringify(low));
  assert.ok(Math.abs(low.direct.value-low.deferred.value)<=2&&low.deferred.error===0,JSON.stringify(low));
  report.skyFrequency=frequency;
  const deferred=await gpu.evaluate(()=>compareDeferredSky());
  assert.equal(deferred.inLoop,false);assert.equal(deferred.deferred,true);assert.ok(deferred.lit>100,JSON.stringify(deferred));
  assert.ok(deferred.differing<=deferred.lit*.002&&deferred.maximum<=24,JSON.stringify(deferred));
  for(const sky of deferred.skies){assert.equal(sky.bad,0,JSON.stringify(sky));assert.ok(sky.mapped>=sky.escaped*.99&&sky.mapped>0,JSON.stringify(sky));}
  const product=deferred.product;assert.equal(product.skyLit,true);assert.ok(product.skyBuilds>0&&product.refineBuilds>0,JSON.stringify(product));assert.equal(product.skyWidth,640);assert.equal(product.skyHeight,400);assert.equal(product.glError,0);assert.ok(product.productLit>100,JSON.stringify(product));
  // Footprint widening redistributes star light without creating or losing it
  // (display light within 15%; the tone curve is not linear in bright cores).
  const widened=await gpu.evaluate(()=>compareDeferredSky(true));const ratio=widened.flux[1]/widened.flux[0];
  assert.ok(widened.differing>0&&ratio>.85&&ratio<1.15,JSON.stringify({ratio,widened}));report.starFootprint={ratio,differing:widened.differing};
  report.deferredSky=deferred;console.log('GPU PASS deferred sky',deferred.differing,deferred.maximum);
  for(const scene of ['isolated','quasar']){
   const turn=await gpu.evaluate(s=>compareTurn(s),scene),text=JSON.stringify(turn);
   assert.equal(turn.reused,true,text);assert.ok(turn.reuses>0,text);if(scene==='isolated')assert.ok(turn.moved>turn.lit*.1,text);
   assert.ok(turn.differing<=turn.lit*.005,text);
   const product=turn.product;assert.equal(product.geodesicAfter,product.geodesicBefore,text);assert.equal(product.refineAfter,product.refineBefore,text);assert.ok(product.turnReuses>=5&&product.samples===4,text);assert.equal(product.glError,0,text);
   report[scene+'Turn']=turn;console.log('GPU PASS turn reuse',scene,turn.differing,turn.maximum,turn.moved);
  }
  const temporal=await gpu.evaluate(async()=>{
   await runPhysicalCase({scene:'m87',density:4096});const engine=currentEngine,first=engine.readback(),build=engine.metrics.geodesicBuilds,initialGain=engine.metrics.displayGain;
   caseState.time=4;engine.draw({width:640,height:400,scale:400*.028},0);const later=engine.readback();let difference=0;
   for(let i=0;i<first.radiance.length;i++)difference+=Math.abs(first.radiance[i]-later.radiance[i]);
   const before=engine.metrics.geodesicBuilds;caseState.exposure=2;engine.draw({width:640,height:400,scale:400*.028},0);const same=engine.readback();let changed=0;
   for(let i=0;i<same.radiance.length;i++)if(same.radiance[i]!==later.radiance[i])changed++;
   const after=engine.metrics.geodesicBuilds,pausedGain=engine.metrics.displayGain;
   caseState.paused=false;engine.draw({width:640,height:400,scale:400*.028},0);
   return {difference,changed,build,before,after,initialGain,pausedGain,playingGain:engine.metrics.displayGain};
  });
  assert.ok(temporal.pausedGain>0&&temporal.pausedGain!==temporal.initialGain);assert.equal(temporal.pausedGain,temporal.playingGain);
  assert.ok(temporal.difference>1);assert.equal(temporal.changed,0);assert.equal(temporal.before,temporal.after);report.temporal=temporal;
  const continuation=await gpu.evaluate(async()=>{
   const snapshots=[],errors=[];
   const metadata=await fetch('../dist/data/grmhd-torus.json').then(response=>response.json());
   // Pass the dataset shape as well as its digest so the worker can validate
   // regenerated checkpoints without hard-coding this one history.
   const checkpointSpec={...metadata.checkpoint,cells:metadata.resolution[0]*metadata.resolution[1],components:metadata.components.length};
   const checkpointTime=metadata.times[metadata.times.length-1];
   const solver=BlackHoleGrmhdContinuation.create({
    historyEndTime:checkpointTime,
    workerUrl:'../dist/grmhd-worker.js',
    wasmUrl:'../dist/solver/grmhd-runtime.wasm',
    checkpointUrl:'../dist/data/grmhd-torus.checkpoint.bin.gz',
    checkpointSpec,
    onSnapshot:entry=>snapshots.push({time:entry.time,diagnostics:entry.diagnostics}),
    onError:error=>errors.push(error)
   });
   solver.start();solver.advanceTo(820);await new Promise(resolve=>setTimeout(resolve,100));const pausedAt=solver.latest();
   solver.setActive(true);solver.advanceTo(840);const deadline=performance.now()+10000;while(performance.now()<deadline&&solver.latest()<840)await new Promise(resolve=>setTimeout(resolve,20));
   const computedAt=solver.latest(),firstSnapshot=snapshots[0]||null;
   solver.reset();const resetDeadline=performance.now()+3000;while(performance.now()<resetDeadline&&(solver.status!=='ready'||solver.latest()!==checkpointTime))await new Promise(resolve=>setTimeout(resolve,20));
   const resetAt=solver.latest(),status=solver.status;solver.destroy();return {checkpointTime,pausedAt,computedAt,resetAt,status,snapshots:snapshots.length,firstSnapshot,errors};
  });
  assert.equal(continuation.errors.length,0,JSON.stringify(continuation));assert.equal(continuation.pausedAt,continuation.checkpointTime);assert.ok(continuation.computedAt>=continuation.checkpointTime+40,JSON.stringify(continuation));assert.ok(continuation.snapshots>0);assert.ok(continuation.firstSnapshot.diagnostics[1]===1);assert.equal(continuation.resetAt,continuation.checkpointTime);assert.equal(continuation.status,'ready');report.continuation=continuation;
  const coefficients=await gpu.evaluate(()=>probeCoefficients());
  for(let i=0;i<4;i++)if(coefficients.cpu.j[i]!==0)assert.ok(Math.abs(coefficients.gpu[0][i]/coefficients.cpu.j[i]-1)<.001);
  for(const [actual,expected] of [[coefficients.gpu[1][0],coefficients.cpu.planck],[coefficients.gpu[1][1],coefficients.cpu.rho[0]],[coefficients.gpu[1][2],coefficients.cpu.rho[2]],[coefficients.gpu[1][3],coefficients.cpu.hotPlanck]])assert.ok(Math.abs(actual/expected-1)<.001);
  report.coefficientProbe=coefficients;
  report.transferProbe=await gpu.evaluate(()=>probeTransfer());
  for(const test of report.transferProbe)for(let i=0;i<2;i++)for(let j=0;j<4;j++){assert.ok(Number.isFinite(test.actual[i][j]),JSON.stringify(test));assert.ok(Math.abs(test.actual[i][j]-test.expected[i][j])<1e-4,JSON.stringify(test));}
  await gpu.close();

  const page=await browser.newPage({viewport:{width:1280,height:800},reducedMotion:'reduce'});
  page.on('pageerror',e=>report.errors.push(e.message));
  page.on('console',m=>{if(['warning','error'].includes(m.type()))report.errors.push(m.type()+': '+m.text());});
  await page.addInitScript(()=>{
   // Only the optional agent registry is substituted. The real app, DOM,
   // interaction handlers, shared validator and GPU renderer all execute.
   window.observationTools={};Object.defineProperty(document,'modelContext',{configurable:true,value:{registerTool(tool){observationTools[tool.name]=tool;}}});
  });
  await page.goto(base+'/dist/');await page.waitForFunction(()=>observationTools.get_observation);
  const observe=()=>page.evaluate(()=>observationTools.get_observation.execute({}));
  const configure=options=>page.evaluate(o=>observationTools.configure_observation.execute(o),options);
  // The live state is shared with WebMCP, but each UI group is a native
  // disclosure. Open only the group needed by a browser interaction so the
  // check covers the same keyboard/focus path as a person using the panel.
  const openGroup=async id=>{const group=page.locator(`#${id}`);if(await group.getAttribute('open')===null)await group.locator('summary').click();};
  let obs=await observe();assert.equal(obs.render.mode,'webgl2-volume-grrt');assert.equal(obs.controlsExpanded,false);assert.equal(obs.paused,true);
  assert.equal(obs.scene,'afterglow');assert.equal(obs.tilt,4);assert.equal(obs.presetCustomized,false);
  assert.equal(obs.computationalRadius,20);assert.equal(obs.initialObserverDistance,80);
  await page.waitForFunction(()=>observationTools.get_observation.execute({}).render.turbulenceStatus==='ready');
  assert.equal(obs.galaxy,true);
  assert.equal(await page.locator('#flight-status').isVisible(),false);
  assert.equal(await page.locator('#controls button').first().isVisible(),false);
  // The original extended disc still reaches the observer and obscures the
  // edge-on view. Exercise it independently of the new finite annulus.
  obs=await configure({scene:'quasar'});
  assert.equal(obs.tilt,8);assert.equal(obs.presetCustomized,false);assert.equal(obs.computationalRadius,8192);assert.equal(obs.initialObserverDistance,8192);
  // Check the marker's painted position, not just the angle in application state.
  const dialOffset=()=>page.locator('.dial-index').evaluate(index=>{
   const mark=index.getBoundingClientRect(),dial=index.ownerSVGElement.getBoundingClientRect();
   return (mark.left+mark.right-dial.left-dial.right)/2;
  });
  assert.ok(await dialOffset()>1,'Positive elevation should point right of centre');
  await configure({tilt:0});
  await page.waitForFunction(()=>observationTools.get_observation.execute({}).render.progressiveSamples===4&&document.querySelector('#flight-status').textContent.includes('内盘'));
  assert.ok(Math.abs(await dialOffset())<1,'Edge-on view should centre the dial');
  assert.equal(await page.locator('#flight-status').isVisible(),true);
  await page.screenshot({path:path.join(output,'quasar-edge-on.png')});
  await configure({tilt:8});await page.waitForFunction(()=>document.querySelector('#flight-status').hidden);
  await page.locator('.control-toggle').click();assert.equal(await page.locator('#scene-choice').isVisible(),true);
  await page.getByRole('button',{name:'快捷键与手势'}).click();
  assert.ok(await page.getByRole('dialog').isVisible());
  await page.keyboard.press('Escape');
  assert.equal(await page.getByRole('dialog').isVisible(),false);
  assert.equal((await observe()).controlsExpanded,true,'Closing help must leave controls open');
  // Visibility must follow the native hidden attribute, not just its DOM value.
  assert.equal(await page.locator('#solver-readout').isVisible(),false);
  assert.equal(await page.locator('#solver-readout').evaluate(e=>e.getBoundingClientRect().height),0);
  assert.equal(await page.locator('#physics-group').getAttribute('open'),'');assert.equal(await page.locator('#imaging-group').getAttribute('open'),null);assert.equal(await page.locator('#camera-group').getAttribute('open'),null);assert.equal(await page.locator('#model-group').getAttribute('open'),null);
  // Toggling an inner disclosure must never close the outer panel or change
  // the observation expansion state exposed through WebMCP.
  await page.locator('#imaging-group > summary').click();assert.equal((await observe()).controlsExpanded,true);
  // Fill the panel so a miscounted header offset would push its last row
  // outside the viewport, even when the shorter initial group fits.
  const footer=await page.locator('.panel-actions').boundingBox();
  assert.ok(footer.y+footer.height<=page.viewportSize().height,'Desktop feedback row falls below the viewport');
  report.ui.push({name:'angle dial, help dialog and visible desktop footer',footer});
  await page.locator('#imaging-group > summary').click();
  // Actual effective parameters own customization. Display-only/camera changes
  // cannot make the preset appear modified; returning physics clears it.
  await configure({exposure:1.2,zoom:1.1,display:'accuracy',density:16000});assert.equal((await observe()).presetCustomized,false);
  await configure({spin:.7});assert.equal((await observe()).presetCustomized,true);assert.equal(await page.locator('#preset-customized').isVisible(),true);
  await configure({spin:.65});assert.equal((await observe()).presetCustomized,false);assert.equal(await page.locator('#restore-preset').isVisible(),false);
  await configure({band:'bolometric'});assert.equal((await observe()).presetCustomized,true);await configure({band:'visible'});assert.equal((await observe()).presetCustomized,false);
  await configure({scene:'charged',model:'schwarzschild',zoom:3,tilt:-18});await page.screenshot({path:path.join(output,'custom-preset-desktop.png')});obs=await observe();assert.equal(obs.scene,'charged');assert.equal(obs.presetCustomized,true);assert.equal(obs.spin,0);assert.equal(obs.charge,0);
  await page.locator('#restore-preset').click();obs=await observe();assert.equal(obs.scene,'charged');assert.equal(obs.model,'kerr-newman');assert.equal(obs.spin,.55);assert.equal(obs.charge,.6);assert.equal(obs.tilt,18);assert.equal(obs.zoom,1);assert.equal(obs.paused,true);assert.equal(obs.falling,false);assert.equal(obs.presetCustomized,false);
  // Inspect actual native inputs: range assignment can silently round a value
  // and a number field can be out of bounds even when shared state is valid.
  const spinEntry=page.locator('#spin-value');
  await configure({spin:.5,charge:.5});await spinEntry.fill('.99');await spinEntry.press('Tab');
  obs=await observe();assert.equal(obs.spin,Math.sqrt(.998**2-.5**2));
  assert.equal(Number(await spinEntry.inputValue()),obs.spin);
  // WebKit serializes a native range to 15 significant digits.
  assert.equal(Number(await page.locator('#spin').inputValue()).toPrecision(15),obs.spin.toPrecision(15));
  assert.equal(await spinEntry.evaluate(element=>element.validity.valid),true);
  const clampedSpin=obs.spin;
  await openGroup('camera-group');
  const speedEntry=page.locator('#speed-value');
  await speedEntry.fill('1.24');await speedEntry.press('Enter');
  assert.equal((await observe()).speed,1.24);assert.equal(Number(await speedEntry.inputValue()),1.24);
  assert.equal(Number(await page.locator('#speed').inputValue()),1.24);assert.equal(await speedEntry.evaluate(element=>element.validity.valid),true);
  await configure({speed:1});await speedEntry.press('ArrowUp');await speedEntry.press('Tab');
  assert.equal((await observe()).speed,1.1,'Exact entry lost the usual playback speed keyboard increment');
  // A focused readout follows wheel zoom until actual typing starts. A draft
  // survives another wheel gesture and commits through the normal blur event.
  const zoomEntry=page.locator('#zoom-value');
  await zoomEntry.focus();await page.mouse.move(100,180);await page.mouse.wheel(0,-150);
  await page.waitForFunction(()=>observationTools.get_observation.execute({}).zoom>1.1);
  const wheelZoom=(await observe()).zoom;
  assert.equal(Number(await zoomEntry.inputValue()),wheelZoom);
  await zoomEntry.press('Tab');assert.equal(Number(await zoomEntry.inputValue()),wheelZoom);
  await zoomEntry.fill('1.75');await page.mouse.wheel(0,-150);
  await page.waitForFunction(previous=>observationTools.get_observation.execute({}).zoom>previous,wheelZoom);
  assert.equal(await zoomEntry.inputValue(),'1.75');await zoomEntry.press('Tab');assert.equal((await observe()).zoom,1.75);
  report.ui.push({name:'exact spin constraint and playback speed; wheel zoom with a focused readout or draft',clampedSpin,wheelZoom});
  await configure({speed:1});
  await configure({scene:'quasar',display:'intensity',exposure:1});assert.equal((await observe()).tilt,8);
  await openGroup('imaging-group');
  // Wait for the configured frame itself before comparing cache counters; the
  // preceding preset may also have advertised refined quality.
  await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
  await page.waitForFunction(()=>{const r=observationTools.get_observation.execute({}).render;return r.traceQuality==='refined'&&r.diagnosticCurrent&&!r.diagnosticPending;});
  const exposureBefore=(await observe()).render;
  await page.locator('#exposure').focus();await page.keyboard.press('ArrowRight');await page.waitForTimeout(100);
  const exposureBox=await page.locator('#exposure').boundingBox();await page.mouse.move(exposureBox.x+exposureBox.width*.3,exposureBox.y+exposureBox.height/2);await page.mouse.down();await page.mouse.move(exposureBox.x+exposureBox.width*.45,exposureBox.y+exposureBox.height/2,{steps:3});await page.mouse.up();await page.waitForTimeout(100);
  const exposureAfter=(await observe()).render;for(const key of ['geodesicBuilds','modelBuilds','profileBuilds','observerBuilds','spectrumBuilds'])assert.equal(exposureAfter[key],exposureBefore[key],key+' changed on exposure');
  report.exposure={before:exposureBefore.geodesicBuilds,after:exposureAfter.geodesicBuilds,source:exposureAfter.timingSource};
  await configure({spin:.7,paused:false});await page.locator('#restore-preset').click();assert.equal((await observe()).paused,false);await configure({paused:true});
  await page.locator('#reset').click();obs=await observe();assert.equal(obs.tilt,8);assert.equal(obs.presetCustomized,false);assert.equal(obs.paused,true);
  await page.locator('.control-toggle').click();await page.screenshot({path:path.join(output,'thermal-default-0.png')});await page.locator('.control-toggle').click();
  report.ui.push({name:'native presets; modify, revert, restore; effective parameters; preserved playback; quasar reset at 8°',computationalRadius:obs.computationalRadius,initialObserverDistance:obs.initialObserverDistance});
  // A drag on the image keeps the panel open so a setting can be compared from
  // any angle; a stationary click closes it. Reset then restores only the camera.
  const stage=await page.locator('#cosmos').boundingBox(),grab={x:stage.x+stage.width*.25,y:stage.y+stage.height*.5};
  await page.mouse.move(grab.x,grab.y);await page.mouse.down();await page.mouse.move(grab.x+40,grab.y+30,{steps:4});await page.mouse.up();
  obs=await observe();assert.equal(obs.controlsExpanded,true);assert.notEqual(obs.tilt,8);
  await page.mouse.down();await page.mouse.move(grab.x+85,grab.y+50,{steps:3});await page.mouse.move(grab.x+40,grab.y+30,{steps:3});await page.mouse.up();
  assert.equal((await observe()).controlsExpanded,true,'A returning drag was treated as a tap');
  await page.mouse.click(grab.x,grab.y);assert.equal((await observe()).controlsExpanded,false);
  await page.locator('.control-toggle').click();await page.locator('#reset').click();obs=await observe();assert.equal(obs.tilt,8);assert.equal(obs.scene,'quasar');
  report.ui.push({name:'drag keeps panel open, tap closes it, camera-only reset'});
  await page.locator('#scene-choice').focus();await page.keyboard.press('ArrowDown');await page.keyboard.press('Enter');
  await page.locator('#scene-choice').selectOption('stellar');await page.waitForTimeout(300);obs=await observe();assert.equal(obs.mass,10);assert.equal(obs.band,'xray');
  await page.keyboard.press('Escape');assert.equal((await observe()).controlsExpanded,false);assert.equal(await page.locator('.control-toggle').evaluate(e=>document.activeElement===e),true);
  await page.screenshot({path:path.join(output,'stellar-desktop.png')});report.ui.push({name:'desktop, keyboard, native scene select, mass/band and Esc',samples:obs.samples});
  const unchanged=await observe();const invalid=await page.evaluate(()=>{try{observationTools.configure_observation.execute({model:'kerr-newman',spin:.99,charge:.9});return false;}catch{return true;}});
  assert.equal(invalid,true);obs=await observe();assert.equal(obs.model,unchanged.model);assert.equal(obs.spin,unchanged.spin);assert.equal(obs.charge,unchanged.charge);
  await configure({scene:'m87',display:'linear',density:32000});await page.waitForFunction(()=>observationTools.get_observation.execute({}).render.dataStatus==='ready');
  await page.waitForFunction(()=>{const r=observationTools.get_observation.execute({}).render;return r.diagnosticCurrent&&!r.diagnosticPending;});obs=await observe();assert.equal(obs.spin,.9375);assert.equal(obs.render.unfinishedRays,0);assert.equal(obs.render.invalidRays,0,JSON.stringify(obs));
  await page.screenshot({path:path.join(output,'m87-polarization.png')});
  await page.locator('.control-toggle').click();assert.equal(await page.locator('#spin').isDisabled(),true);assert.equal(await page.locator('#band option[value="visible"]').isDisabled(),true);
  // Solver diagnostics have their own disclosure, present only for data-driven
  // scenes. Open it to verify actual visibility.
  await openGroup('solver-group');
  assert.equal(await page.locator('#solver-readout').isVisible(),true);
  await page.locator('#solver-group > summary').click();
  for(const model of ['schwarzschild','reissner','kerr-newman'])assert.equal(await page.locator(`[data-model="${model}"]`).isDisabled(),true);
  assert.match(await page.locator('#physics-help').textContent(),/模拟数据固定为克尔时空，a=0.9375、Q=0/);
  // Include unrelated valid fields in each rejected patch to prove there are
  // no partial writes to camera, pause intent, exposure, or scene provenance.
  for(const patch of [{model:'schwarzschild',exposure:2,paused:false,zoom:2},{spin:.65,tilt:-18},{charge:.2,exposure:2},{band:'visible',density:16000}]){
   const before=await observe();const rejected=await page.evaluate(o=>{try{observationTools.configure_observation.execute(o);return false;}catch{return true;}},patch);assert.equal(rejected,true);
   const after=await observe();for(const key of ['scene','model','spin','charge','band','exposure','paused','zoom','tilt','density','falling','presetCustomized'])assert.equal(after[key],before[key],key);
  }
  await page.keyboard.press('Escape');report.ui.push({name:'recorded metric, band guard, genuine Stokes display',samples:obs.samples});
  for(const scene of ['sgrA','jet']){await configure({scene});await page.locator('.control-toggle').click();assert.equal(await page.locator('[data-model="schwarzschild"]').isDisabled(),true);assert.equal((await observe()).presetCustomized,false);await page.keyboard.press('Escape');}
  await configure({scene:'charged',density:32000});await page.waitForTimeout(250);obs=await observe();assert.equal(obs.model,'kerr-newman');assert.ok(obs.charge>0);assert.ok(obs.isco>1+Math.sqrt(1-obs.spin**2-obs.charge**2));
  assert.equal(await page.locator('#solver-readout').evaluate(e=>getComputedStyle(e).display),'none');
  await configure({scene:'isolated',observer:'infall',zoom:12,density:16000});await page.waitForFunction(()=>observationTools.get_observation.execute({}).flight.stage==='inside');
  await page.waitForTimeout(300);obs=await observe();assert.equal(obs.flight.fade,0);assert.equal(obs.render.unfinishedRays,0);assert.equal(obs.render.invalidRays,0,JSON.stringify(obs));
  await page.screenshot({path:path.join(output,'infall-interior.png')});report.ui.push({name:'interior timelike observer without cinematic fade',radius:obs.flight.r});
  await page.locator('#cosmos').focus();await page.keyboard.press('Escape');await page.waitForTimeout(250);assert.equal((await observe()).zoom,1);
  await page.emulateMedia({reducedMotion:'no-preference'});await page.waitForFunction(()=>!document.getElementById('fall').disabled);
  await configure({scene:'stellar',paused:false,zoom:3,density:16000,falling:true});
  const start=(await observe()).flight.r;await page.waitForTimeout(800);const advanced=(await observe()).flight.r;assert.ok(advanced<start);
  assert.equal((await observe()).falling,true);
  await configure({paused:true});const stopped=(await observe()).flight.r;await page.waitForTimeout(250);assert.equal((await observe()).flight.r,stopped);
  await page.emulateMedia({reducedMotion:'reduce'});await page.waitForFunction(()=>document.getElementById('fall').disabled);await configure({paused:false});const reduced=(await observe()).flight.r;await page.waitForTimeout(250);assert.equal((await observe()).flight.r,reduced);assert.equal((await observe()).falling,false);assert.equal(await page.locator('#fall').isDisabled(),true);
  report.ui.push({name:'proper-time journey, pause, runtime reduced-motion camera freeze',start,advanced});
  // Mobile layout and duplicate-resize behavior live in mobile-controls.cjs.
  await configure({scene:'m87',paused:true,density:32000});
  await page.setViewportSize({width:844,height:390});await page.waitForTimeout(250);await page.locator('.control-toggle').click();const landscape=await page.evaluate(()=>({width:document.documentElement.scrollWidth,viewport:innerWidth,controls:document.getElementById('controls').getBoundingClientRect().toJSON()}));assert.equal(landscape.width,landscape.viewport);assert.ok(landscape.controls.top>=0&&landscape.controls.bottom<=391);
  // The short desktop panel owns overflow when its fixed rows cannot both fit.
  // Reaching the action row is part of the contract, not just clipping its box.
  await page.locator('#controls').evaluate(element=>{element.scrollTop=element.scrollHeight;});const landscapeAction=await page.locator('#reset').boundingBox();assert.ok(landscapeAction.y>=0&&landscapeAction.y+landscapeAction.height<=390);await page.screenshot({path:path.join(output,'short-landscape.png')});await page.keyboard.press('Escape');assert.equal((await observe()).controlsExpanded,false);report.ui.push({name:'short desktop panel keeps actions reachable',landscape,landscapeAction});
  await page.close();

  const corrupted=await browser.newPage({viewport:{width:640,height:400},reducedMotion:'reduce'});
  await corrupted.route('**/afterglow-mri.bin*',async route=>{
   const response=await route.fetch(),data=await response.body();data[0]^=1;
   await route.fulfill({response,body:data});
  });
  await corrupted.goto(base+'/dist/');
  await corrupted.locator('#flight-status').filter({hasText:'平滑薄盘'}).waitFor({state:'visible'});
  await corrupted.locator('.control-toggle').click();
  await corrupted.locator('#scene-choice').selectOption('quasar');
  await corrupted.locator('#flight-status').waitFor({state:'hidden'});
  report.ui.push({name:'MRI integrity failure keeps a smooth thermal disk and permits switching scenes'});
  await corrupted.close();
  const fallback=await browser.newPage({viewport:{width:390,height:844},reducedMotion:'reduce'});await fallback.addInitScript(()=>{const original=HTMLCanvasElement.prototype.getContext;HTMLCanvasElement.prototype.getContext=function(kind,...args){return kind==='webgl2'?null:original.call(this,kind,...args);};});
  fallback.on('pageerror',e=>report.errors.push(e.message));
  await fallback.goto(base+'/dist/');await fallback.waitForFunction(()=>document.getElementById('cosmos').width===innerWidth&&document.getElementById('particle-count').textContent.includes('PT'));
  assert.equal(await fallback.locator('#scene-choice').isDisabled(),true);assert.equal(await fallback.locator('#fall').isDisabled(),true);assert.match(await fallback.locator('#render-state').textContent(),/兼容/);
  await fallback.locator('.control-toggle').click();assert.equal(await fallback.locator('#tilt-value').inputValue(),'8');await fallback.locator('#reset').click();assert.equal(await fallback.locator('#tilt-value').inputValue(),'8');await fallback.keyboard.press('Escape');assert.equal(await fallback.locator('.control-shell').getAttribute('open'),null);
  await fallback.screenshot({path:path.join(output,'canvas-fallback.png')});
  // A cached backdrop must respond to the sky switch. With no sky or
  // automatic camera motion, changes during playback come from the disk.
  const projection=await fallback.evaluate(async()=>{
   const canvas=document.getElementById('cosmos'),context=canvas.getContext('2d');
   const frame=()=>new Promise(resolve=>requestAnimationFrame(resolve));
   const pixels=()=>context.getImageData(0,0,canvas.width,canvas.height).data;
   const changes=(a,b)=>a.reduce((n,value,i)=>n+Number(Math.abs(value-b[i])>3),0);
   const sky=document.getElementById('galaxy'),pause=document.getElementById('pause');
   const initial=pixels();
   sky.click();await frame();const isolated=pixels();
   sky.click();await frame();const restored=changes(initial,pixels());
   sky.click();await frame();
   pause.click();
   for(let i=0;i<8;i++)await frame();
   pause.click();await frame();const stopped=pixels();
   await frame();
   return {count:document.getElementById('density').valueAsNumber,sky:changes(initial,isolated),restored,
    motion:changes(isolated,stopped),paused:changes(stopped,pixels())};
  });
  assert.equal(projection.count,5000);
  assert.ok(projection.sky>100&&projection.restored===0&&projection.motion>1000&&projection.paused===0,JSON.stringify(projection));
  report.ui.push({name:'Canvas fallback, limits, reset, sky switch and moving trails',projection});await fallback.close();
  assert.deepEqual(report.errors,[]);report.passed=true;
  console.log('PASS: '+report.gpu.length+' actual GPU cases, float32 coefficient oracles, causal movie changes, exposure invariance, production controls, atomic validation, interior observer, proper-time journey, reduced motion, short desktop layout and Canvas fallback.');
 }catch(error){report.failure=error.stack;throw error;}
 finally {fs.writeFileSync(path.join(output,'report.json'),JSON.stringify(report,null,2)+'\n');await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
