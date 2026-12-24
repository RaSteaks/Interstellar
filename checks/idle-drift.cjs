const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const vm=require('node:vm');
const dist=path.join(__dirname,'../dist');
const speed=.02*Math.PI/180;
const near=(actual,expected)=>assert.ok(Math.abs(actual-expected)<1e-10,`${actual} != ${expected}`);

// Run the production app and gesture handlers with a controllable clock. Only the
// DOM and GPU are doubles; no drift or interaction-state logic is copied here.
function fixture(reduced=false,hash='',compiling=0){
 let now=0,nextId=1,state,drawn,refinements=0,draws=0,rate=60;const frames=new Map(),timers=new Map(),nodes=new Map(),registry=new Map();
 const rendererMetrics={dataStatus:'ready',timingSource:'cpu-submit',grmhdResolution:[64,64],grmhdFrames:41,latestSimulationTime:800};
 class Target{
  constructor(){
   this.listeners=new Map();this.classes=new Set();this.capture=new Set();
   this.classList={toggle:(name,on)=>on?this.classes.add(name):this.classes.delete(name),contains:name=>this.classes.has(name)};
   this.style={setProperty(){}};this.dataset={};this.open=false;this.clientHeight=900;this.attributes=new Map();this.validity={stepMismatch:false};
  }
  addEventListener(type,handler,options={}){
   const list=this.listeners.get(type)||[];list.push({handler,options});this.listeners.set(type,list);
  }
  fire(type,data={}){
   const event={button:0,pointerId:1,pointerType:'mouse',clientX:100,clientY:100,scale:1,deltaY:0,deltaMode:0,preventDefault(){},...data};
   for(const {handler,options} of this.listeners.get(type)||[])if(!options.signal?.aborted)handler(event);
  }
  querySelector(selector){assert.equal(selector,'summary');return node('summary');}
  setAttribute(name,value){this.attributes.set(name,value);}getAttribute(name){return this.attributes.get(name)??null;}focus(){}contains(){return false;}
  setPointerCapture(id){this.capture.add(id);}
  hasPointerCapture(id){return this.capture.has(id);}
  releasePointerCapture(id){this.capture.delete(id);}
  getBoundingClientRect(){return {width:1440,height:900};}
 }
 const node=id=>{if(!nodes.has(id))nodes.set(id,new Target());return nodes.get(id);};
 const document=new Target(),window=new Target(),media=new Target();
 document.hidden=false;media.matches=reduced;
 document.querySelector=selector=>node(selector.slice(1));document.getElementById=node;
 const models=['schwarzschild','kerr','reissner','kerr-newman'].map(value=>{const element=new Target();element.dataset.model=value;return element;});
 const presets=['top','cinema'].map(value=>{const element=new Target();element.dataset.preset=value;return element;});
 document.querySelectorAll=selector=>selector==='[data-model]'?models:selector==='[data-preset]'?presets:[];
 window.matchMedia=()=>media;window.devicePixelRatio=1;
 document.modelContext={registerTool:tool=>registry.set(tool.name,tool)};
 node('band').options=['visible','xray','radio','bolometric'].map(value=>({value,disabled:false}));
 // Keep validation bounds tied to the real page rather than a second set of limits.
 for(const [,id,attributes] of fs.readFileSync(path.join(dist,'index.html'),'utf8').matchAll(/<input id="([^"]+)"([^>]+)>/g)){
  for(const [,name,value] of attributes.matchAll(/(min|max|step|value)="([^"]+)"/g))node(id)[name]=value;
 }
 const location={hash,pathname:'/',search:'',href:''},history={state:null,replaceState(_,__,url){location.hash=url.startsWith('#')?url:'';}};
 const context={document,window,console,AbortController,URLSearchParams,location,history,navigator:{},performance:{now:()=>now},ResizeObserver:class{observe(){}},
  requestAnimationFrame:handler=>{const id=nextId++;frames.set(id,handler);return id;},cancelAnimationFrame:id=>frames.delete(id),
  setTimeout:(handler,delay)=>{const id=nextId++;timers.set(id,{handler,at:now+delay});return id;},clearTimeout:id=>timers.delete(id),
  BlackHolePhysicalRenderer:{precompile:()=>compiling?()=>now>=compiling:null,create:options=>{state=options.state;return {kind:'webgl',physical:true,count:()=>state.density,draw(size){drawn=size;draws++;},refine(){refinements++;},metrics:rendererMetrics};}}
 };
 vm.createContext(context);
 // Use the real timelike camera/scene logic; only rasterization remains a double.
 for(const file of ['physics.js','navigation.js','relativity.js','astrophysics.js','app.js'])vm.runInContext(fs.readFileSync(path.join(dist,file),'utf8'),context,{filename:file});
 function advance(seconds){
  for(let i=0;i<Math.round(seconds*rate);i++){
   now+=1000/rate;
   for(const [id,item] of [...timers])if(item.at<=now){timers.delete(id);item.handler();}
   const pending=[...frames.values()];frames.clear();for(const handler of pending)handler(now);
  }
 }
 function preference(matches){media.matches=matches;media.fire('change',{matches});}
 return {advance,preference,location,refresh:value=>{rate=value;},draws:()=>draws,state:()=>state,scenes:context.BlackHoleAstrophysics.scenes,metrics:rendererMetrics,surface:node('cosmos'),drawn:()=>drawn,shell:node('control-shell'),document,window,node,models,refinements:()=>refinements,configure:settings=>registry.get('configure_observation').execute(settings),observe:()=>registry.get('get_observation').execute({})};
}

const baseline=fixture(),initialView=baseline.observe().flight;
baseline.advance(30);near(baseline.state().drift,30*speed);
baseline.configure({yaw:.4,tilt:36,zoom:2});baseline.advance(.2);baseline.configure({paused:true});
const elapsedBeforeReset=baseline.state().time;
baseline.node('reset').fire('click');
assert.deepEqual(baseline.observe().flight,initialView);assert.equal(baseline.state().time,elapsedBeforeReset);

// Ignored mouse buttons must never create a hold that their release cannot clear.
for(const button of [1,2]){
 const app=fixture();app.advance(2);
 app.surface.fire('pointerdown',{button});app.surface.fire('pointerup',{button});app.advance(12);
 near(app.state().drift,14*speed);
}

// Native trackpad gestures may emit no pointer events and may remain still for
// longer than the idle timeout; pointer release must not end a native hold either.
for(const mixed of [false,true]){
 const app=fixture();app.advance(2);
 if(mixed)app.surface.fire('pointerdown');
 app.surface.fire('gesturestart');
 if(mixed)app.surface.fire('pointerup');
 app.advance(2);const held=app.state().drift;app.advance(12);near(app.state().drift,held);
 app.surface.fire('gesturechange',{scale:1.1});app.advance(12);near(app.state().drift,held);
 app.surface.fire('gestureend');app.advance(5);near(app.state().drift,held);
 app.advance(5);assert.ok(app.state().drift>held);
}

// A remaining finger keeps the camera held; every release/cancel path can resume.
for(const release of ['pointerup','pointercancel','lostpointercapture']){
 const app=fixture();app.advance(2);
 app.surface.fire('pointerdown',{pointerId:1});app.surface.fire('pointerdown',{pointerId:2});
 app.surface.fire(release,{pointerId:2});app.advance(2);
 const held=app.state().drift;app.advance(12);near(app.state().drift,held);
 app.surface.fire(release,{pointerId:1});app.advance(5);near(app.state().drift,held);
 app.advance(5);assert.ok(app.state().drift>held);assert.equal(app.surface.capture.size,0);
}
const cancelled=fixture();cancelled.advance(2);cancelled.surface.fire('gesturestart');cancelled.advance(2);
cancelled.window.fire('blur');cancelled.advance(5);const afterCancel=cancelled.state().drift;
cancelled.advance(5);assert.ok(cancelled.state().drift>afterCancel);
const wheel=fixture();wheel.advance(2);wheel.surface.fire('wheel',{deltaY:10});wheel.window.fire('blur');
wheel.advance(5);const afterWheel=wheel.state().drift;wheel.advance(5);assert.ok(wheel.state().drift>afterWheel);

// Reduced motion is a hard camera stop even when disk playback is explicitly
// enabled, both at load and after a live preference change or hidden-page change.
const reduced=fixture(true);reduced.advance(1);reduced.surface.fire('keydown',{key:' '});reduced.advance(12);
near(reduced.state().drift,0);assert.ok(reduced.state().time>0);
for(const hidden of [false,true]){
 const app=fixture();app.advance(2);const angle=app.state().drift;
 if(hidden){app.document.hidden=true;app.document.fire('visibilitychange');}
 app.preference(true);app.advance(2);
 if(hidden){app.document.hidden=false;app.document.fire('visibilitychange');}
 app.surface.fire('keydown',{key:' '});const time=app.state().time;app.advance(12);
 near(app.state().drift,angle);assert.ok(app.state().time>time);
 app.preference(false);app.advance(4);assert.ok(app.state().drift>angle);
}

const paused=fixture();paused.advance(2);paused.surface.fire('keydown',{key:' '});paused.advance(1);
const frozen={...paused.state()};paused.advance(12);
near(paused.state().drift,frozen.drift);near(paused.state().time,frozen.time);
const panel=fixture();panel.advance(2);panel.shell.open=true;panel.shell.fire('toggle');panel.advance(2);
const panelAngle=panel.state().drift;panel.advance(12);near(panel.state().drift,panelAngle);
panel.shell.open=false;panel.shell.fire('toggle');panel.advance(5);near(panel.state().drift,panelAngle);
panel.advance(5);assert.ok(panel.state().drift>panelAngle);

// A dimension write clears the drawing buffer. The app only reports the new
// size; the GPU renderer resizes its canvas with the frame that fills it.
const resizing=fixture();resizing.advance(.1);
const {width:bufferWidth,height:bufferHeight}=resizing.surface;
for(const width of [844,390]){
 resizing.node('scene').getBoundingClientRect=()=>({width,height:844});
 resizing.document.fire('fullscreenchange');resizing.advance(.1);
 assert.deepEqual([resizing.drawn().width,resizing.drawn().height],[width,844]);
 assert.deepEqual([resizing.surface.width,resizing.surface.height],[bufferWidth,bufferHeight]);
}

// While the driver compiles, nothing is built; startup then proceeds as usual.
const deferred=fixture(false,'#scene=quasar',300);
assert.equal(deferred.state(),undefined);deferred.advance(.25);assert.equal(deferred.state(),undefined);
deferred.advance(.1);assert.equal(deferred.state().scene,'quasar');deferred.advance(1);assert.ok(deferred.draws()>50);

// Ambient playback renders every other refresh of a 120 Hz display without
// slowing the clock; a held pointer and a journey use every refresh.
const fast=fixture();fast.refresh(120);fast.advance(1);
const rendered=(seconds,view=fast)=>{const before=view.draws();view.advance(seconds);return view.draws()-before;};
const clock=fast.state().time;near(rendered(1),60);assert.ok(Math.abs(fast.state().time-clock-1)<.02);
fast.node('cosmos').fire('pointerdown',{isPrimary:true});assert.ok(rendered(.5)>=59);
fast.node('cosmos').fire('pointerup',{isPrimary:true});fast.advance(.1);assert.ok(rendered(1)<=61);
fast.configure({falling:true});assert.ok(rendered(.5)>=59);
const normal=fixture();normal.advance(1);near(rendered(1,normal),60);

// The address mirrors the observation after a pause and restores it exactly.
const sharing=fixture();sharing.advance(1);assert.equal(sharing.location.hash,'');
sharing.configure({scene:'stellar',tilt:-31.5,zoom:2.345,yaw:.71,band:'bolometric',display:'linear'});
sharing.advance(.2);assert.equal(sharing.location.hash,'');
sharing.advance(.2);const link=sharing.location.hash;assert.ok(link);
const pick=view=>['scene','model','spin','charge','band','display','observer','look','tilt','zoom','exposure','galaxy'].map(key=>view[key]);
const opened=fixture(false,link);
assert.deepEqual(pick(opened.observe()),pick(sharing.observe()));assert.equal(opened.state().yaw,.71);
opened.advance(1);assert.equal(opened.location.hash,link);
// Selecting a preset keeps the display choice, and the address says so.
opened.configure({scene:'afterglow'});opened.advance(1);assert.equal(opened.location.hash,'#display=linear');
opened.location.hash='#scene=m87';opened.window.fire('hashchange');assert.equal(opened.state().display,'intensity');
opened.configure({exposure:2});opened.location.hash='';opened.window.fire('hashchange');
assert.deepEqual([opened.state().scene,opened.state().exposure],['afterglow',opened.scenes.afterglow.exposure??1]);
// Invalid, unknown and jointly impossible entries never block valid ones.
const damaged=fixture(false,'#scene=quasar&tilt=22&zoom=99&band=gamma&paused=true&spin=&galaxy=no&constructor=1');
assert.deepEqual([damaged.state().scene,damaged.state().tilt,damaged.state().zoom,damaged.state().band,damaged.state().paused,damaged.state().galaxy],['quasar',22,1,'visible',false,true]);
assert.equal(damaged.state().spin,damaged.scenes.quasar.spin);
const unknown=fixture(false,'#scene=toString&tilt=12');assert.deepEqual([unknown.state().scene,unknown.state().tilt],['afterglow',12]);
unknown.location.hash='#scene=m87';unknown.window.fire('hashchange');
assert.equal(unknown.state().scene,'m87');assert.equal(unknown.state().tilt,unknown.scenes.m87.tilt);

// The WebGL startup view must also be reachable via the preset selector.
// The extended quasar keeps its own 8° elevation and accreting disc.
const presets=fixture(),startup=presets.observe();
assert.equal(startup.scene,'afterglow');assert.equal(startup.presetCustomized,false);
assert.equal(startup.tilt,presets.scenes.afterglow.tilt);assert.equal(startup.observer,'infall');
assert.equal(startup.spin,.6);assert.equal(startup.band,'visible');
assert.equal(startup.mass,1e8);assert.equal(startup.accretionRate,0);
presets.configure({scene:'quasar'});
assert.equal(presets.observe().tilt,8);assert.equal(presets.observe().accretionRate,.015);
presets.node('scene-choice').value='afterglow';presets.node('scene-choice').fire('change');
assert.deepEqual(presets.observe().flight,startup.flight);
assert.equal(presets.observe().scene,'afterglow');assert.equal(presets.observe().presetCustomized,false);
presets.configure({scene:'isolated',spin:.8,charge:.4});assert.equal(presets.observe().presetCustomized,false); // the metric suppresses both dormant values
presets.configure({scene:'charged'});assert.equal(presets.observe().presetCustomized,false);
presets.configure({model:'schwarzschild'});assert.equal(presets.observe().scene,'charged');assert.equal(presets.observe().spin,0);assert.equal(presets.observe().charge,0);assert.equal(presets.observe().presetCustomized,true);
assert.equal(presets.node('preset-customized').hidden,false);assert.equal(presets.node('restore-preset').hidden,false);assert.equal(presets.node('preset-status').hidden,false);
// The header names each effective deviation instead of a generic paragraph.
assert.equal(presets.node('preset-customized').textContent,'已自定义：时空、自旋、电荷');
assert.equal(presets.node('spin-row').hidden,true);assert.equal(presets.node('charge-row').hidden,true);assert.equal(presets.node('physics-meta').textContent,'史瓦西');
presets.configure({model:'kerr-newman'});assert.equal(presets.observe().presetCustomized,false);
assert.equal(presets.node('restore-preset').hidden,true);assert.equal(presets.node('preset-status').hidden,true);
assert.equal(presets.node('spin-row').hidden,false);assert.equal(presets.node('charge-row').hidden,false);assert.equal(presets.node('physics-meta').textContent,'带电旋转 · a 0.55 · Q 0.6');
presets.configure({scene:'quasar',paused:true,exposure:1.8,density:64000,tilt:78,display:'linear',zoom:1.4});
assert.equal(presets.observe().presetCustomized,false);
presets.configure({band:'xray'});assert.equal(presets.observe().presetCustomized,true);
presets.configure({band:'visible'});assert.equal(presets.observe().presetCustomized,false);
presets.configure({spin:.8,falling:true,paused:false});presets.advance(.2);
assert.equal(presets.observe().presetCustomized,true);assert.equal(presets.observe().falling,true);
presets.configure({paused:true});const beforeRestore={...presets.state()};
presets.node('restore-preset').fire('click');
assert.equal(presets.observe().presetCustomized,false);assert.equal(presets.observe().spin,.65);assert.equal(presets.observe().tilt,8);
assert.equal(presets.state().time,0);assert.equal(presets.state().flightRadius,null);assert.equal(presets.state().flightLens,null);assert.equal(presets.observe().falling,false);
assert.equal(presets.observe().paused,beforeRestore.paused);assert.equal(presets.observe().exposure,beforeRestore.exposure);
assert.equal(presets.state().observer,'infall');assert.equal(presets.state().drift,0);
presets.configure({spin:.8,tilt:18});presets.configure({scene:'quasar'});assert.equal(presets.observe().presetCustomized,false);assert.equal(presets.observe().tilt,8);
// Reset returns only the current scene's initial camera; physics, display and playback intent stay.
presets.configure({scene:'stellar'});presets.configure({spin:.5,tilt:40,zoom:3,exposure:2,observer:'static'});presets.node('reset').fire('click');
assert.equal(presets.observe().scene,'stellar');assert.equal(presets.observe().tilt,18);assert.equal(presets.observe().zoom,1);assert.equal(presets.observe().observer,'infall');
assert.equal(presets.observe().spin,.5);assert.equal(presets.observe().exposure,2);assert.equal(presets.observe().paused,true);assert.equal(presets.observe().presetCustomized,true);

// Exact entry, logarithmic zoom and per-parameter restore share the same atomic state owner.
const entry=fixture();entry.configure({paused:true});
entry.node('tilt-value').value='30.5';entry.node('tilt-value').fire('change');assert.equal(entry.observe().tilt,30.5);assert.equal(entry.node('tilt-value').value,'30.5');
entry.node('zoom-value').value='40';entry.node('zoom-value').fire('change');assert.equal(entry.observe().zoom,12);assert.equal(entry.node('zoom-value').value,'12.00');
entry.node('zoom-value').value='';entry.node('zoom-value').fire('change');assert.equal(entry.observe().zoom,12);assert.equal(entry.node('zoom-value').value,'12.00');
entry.node('zoom').value='0';entry.node('zoom').fire('input');assert.equal(entry.observe().zoom,.65);
entry.node('zoom').value='1';entry.node('zoom').fire('input');assert.equal(entry.observe().zoom,12);
entry.configure({zoom:1});near(Number(entry.node('zoom').value),Math.log(1/.65)/Math.log(12/.65));
entry.node('spin-value').value='0.99';entry.node('spin-value').fire('change');assert.equal(entry.observe().spin,.99);
entry.configure({model:'kerr-newman',spin:.5,charge:.5});entry.node('spin-value').value='0.99';entry.node('spin-value').fire('change');
near(entry.observe().spin,Math.sqrt(.998**2-.25));assert.ok(entry.observe().spin**2+entry.observe().charge**2<=.998**2+1e-12);
entry.configure({exposure:3.2,density:320000});assert.equal(entry.node('density-value').textContent,'极致 · 320,000');
entry.node('exposure-label').fire('dblclick');assert.equal(entry.observe().exposure,1);
entry.node('density-label').fire('dblclick');assert.equal(entry.observe().density,128000);assert.equal(entry.node('density-value').textContent,'均衡 · 128,000');
assert.equal(entry.node('imaging-meta').textContent,'可见光 · 强度 · 1.00×');assert.equal(entry.node('camera-meta').textContent,'自由落体 · 30.5° · 1.0×');

// Only a stationary tap outside closes the panel; a drag on the image keeps it open. C toggles it.
const tap=fixture();tap.shell.open=true;
tap.document.fire('pointerdown',{pointerId:3,clientX:100,clientY:100});tap.document.fire('pointerup',{pointerId:3,clientX:160,clientY:130});assert.equal(tap.shell.open,true);
tap.document.fire('pointerdown');tap.document.fire('pointermove',{clientX:150});tap.document.fire('pointermove');tap.document.fire('pointerup');assert.equal(tap.shell.open,true);
tap.document.fire('pointerdown',{button:2});tap.document.fire('pointerup',{button:2});assert.equal(tap.shell.open,true);
tap.document.fire('pointerdown',{pointerId:4,clientX:100,clientY:100});tap.document.fire('pointerdown',{pointerId:5,isPrimary:false,clientX:200,clientY:100});tap.document.fire('pointerup',{pointerId:4,clientX:100,clientY:100});assert.equal(tap.shell.open,true);
tap.document.fire('pointerdown',{pointerId:6,clientX:100,clientY:100});tap.document.fire('pointerup',{pointerId:6,clientX:102,clientY:101});assert.equal(tap.shell.open,false);
tap.document.fire('keydown',{key:'c'});assert.equal(tap.shell.open,true);
tap.document.fire('keydown',{key:'c',target:{matches:()=>true}});assert.equal(tap.shell.open,true);
tap.document.fire('keydown',{key:'C'});assert.equal(tap.shell.open,false);

// GRMHD locks the recorded metric at the interface boundary, including dormant
// charge values, and rejection leaves every state field intact.
for(const scene of ['m87','sgrA','jet']){
 const app=fixture();app.configure({scene});
 for(const button of app.models)assert.equal(button.disabled,button.dataset.model!=='kerr');
 assert.equal(app.node('spin').disabled,true);assert.equal(app.node('charge').disabled,true);
 for(const option of app.node('band').options)assert.equal(option.disabled,option.value!=='radio');
 assert.match(app.node('physics-help').textContent,/模拟数据固定为克尔时空，a=0\.9375、Q=0/);
 // One lock notice replaces the disabled spacetime controls; the summary says why.
 assert.equal(app.node('physics-help').hidden,false);assert.equal(app.node('model-control').hidden,true);assert.equal(app.node('spin-row').hidden,true);
 assert.equal(app.node('physics-meta').textContent,'克尔 · a 0.9375 · 已锁定');assert.equal(app.node('solver-group').hidden,false);
 for(const patch of [{model:'schwarzschild',exposure:2},{model:'kerr-newman',zoom:2},{spin:.65,paused:true},{charge:.4},{band:'visible',tilt:0}]){
  const before=JSON.stringify(app.state());assert.throws(()=>app.configure(patch));assert.equal(JSON.stringify(app.state()),before);
 }
 app.configure({scene:'quasar',model:'schwarzschild'});assert.equal(app.observe().scene,'quasar');assert.equal(app.observe().model,'schwarzschild');
 assert.equal(app.node('spin').disabled,true);assert.equal(app.node('charge').disabled,true);assert.equal(app.models[3].disabled,false);
}

// A paused journey is stationary and refines; native range gestures release
// their interaction hold on pointerup, cancellation and window blur.
const quality=fixture();quality.advance(.2);const prior=quality.refinements();
quality.configure({falling:true});quality.advance(.2);assert.equal(quality.state().interacting,true);
quality.configure({paused:true});quality.advance(.2);assert.equal(quality.state().interacting,false);assert.ok(quality.refinements()>prior);
for(const end of ['pointerup','pointercancel','blur']){
 quality.node('spin').fire('pointerdown',{pointerId:8});quality.advance(.2);assert.equal(quality.state().interacting,true);
 const before=quality.refinements();(end==='blur'?quality.window:quality.document).fire(end,{pointerId:8});quality.advance(.2);
 assert.equal(quality.state().interacting,false);assert.ok(quality.refinements()>before);
}
// Exposure is a display operation even during a native slider drag. Its pointer
// lifecycle must not request coarse tracing or later physical refinement.
const exposure=fixture(true);exposure.advance(.2);const exposureRefinements=exposure.refinements();
exposure.node('exposure').fire('pointerdown',{pointerId:12});exposure.advance(.2);assert.equal(exposure.state().interacting,false);
exposure.node('exposure').value='1.5';exposure.node('exposure').fire('input');exposure.advance(.2);
exposure.document.fire('pointerup',{pointerId:12});exposure.advance(.2);
assert.equal(exposure.observe().exposure,1.5);assert.equal(exposure.state().interacting,false);assert.equal(exposure.refinements(),exposureRefinements);

// Resuming the same journey must keep the lens that fixed its field of view: the
// redundant observer=infall that starts a fall is not a camera change, and once
// animate has replaced viewZoom with the journey's own zoom that value no longer
// carries the original lens calibration.
const resume=fixture();resume.advance(.2);resume.configure({zoom:5});resume.advance(3);
resume.configure({falling:true,paused:false});resume.advance(3);
const framing={lens:resume.state().flightLens,radius:resume.state().flightRadius,start:resume.state().flightStartRadius};
assert.ok(Number.isFinite(framing.lens)&&Number.isFinite(framing.radius));
resume.configure({falling:false,paused:true});
resume.configure({falling:true,paused:false});
assert.equal(resume.state().flightLens,framing.lens);
assert.equal(resume.state().flightRadius,framing.radius);
assert.equal(resume.state().flightStartRadius,framing.start);
// A genuine camera change must still discard the journey and its lens.
resume.configure({tilt:30});
assert.equal(resume.state().flightStartRadius,null);
assert.equal(resume.state().flightLens,null);assert.equal(resume.state().flightRadius,null);assert.equal(resume.observe().falling,false);

// The orbital scene shares the real preset/action path, including atomic
// rejection, pause/resume, terminal replay and reduced-motion restrictions.
const orbital=fixture();orbital.configure({scene:'plunge',tilt:30,paused:true});
assert.equal(orbital.observe().flight.r,80);assert.equal(orbital.node('spin').disabled,true);assert.equal(orbital.node('charge').disabled,true);
for(const button of orbital.models)assert.equal(button.disabled,button.dataset.model!=='schwarzschild');
for(const patch of [{model:'kerr',spin:.5,exposure:2},{spin:.01,paused:false},{charge:.1},{scene:'plunge',model:'reissner'}]){
 const before=JSON.stringify(orbital.state());assert.throws(()=>orbital.configure(patch));assert.equal(JSON.stringify(orbital.state()),before);
}
orbital.node('fall').fire('click');orbital.advance(2);
assert.ok(orbital.observe().flight.r<80&&orbital.observe().flight.orbit>0);
const beforeLook=orbital.observe();orbital.configure({look:'outward'});
assert.equal(orbital.observe().falling,true);assert.equal(orbital.observe().flight.r,beforeLook.flight.r);
assert.deepEqual(orbital.observe().flight.u,beforeLook.flight.u);
orbital.configure({paused:true});const frozenOrbit=JSON.stringify(orbital.observe().flight);orbital.advance(1);assert.equal(JSON.stringify(orbital.observe().flight),frozenOrbit);
orbital.configure({paused:false,speed:3});orbital.advance(18);
assert.equal(orbital.observe().falling,false);assert.equal(orbital.observe().paused,true);assert.equal(orbital.observe().flight.stage,'inside');
assert.equal(orbital.node('fall').attributes.get('aria-label'),'重播绕行坠落旅程');assert.equal(orbital.node('fall-label').textContent,'重播');
orbital.node('fall').fire('click');assert.equal(orbital.observe().falling,true);assert.equal(orbital.observe().paused,false);
assert.equal(orbital.observe().flight.r,80);assert.equal(orbital.observe().flight.orbit,0);assert.equal(orbital.observe().tilt,30);
assert.equal(orbital.observe().look,'outward');
orbital.configure({scene:'quasar'});assert.equal(orbital.models[1].disabled,false);assert.equal(orbital.node('spin').disabled,false);
const quietOrbit=fixture(true);quietOrbit.configure({scene:'plunge'});assert.equal(quietOrbit.node('fall').disabled,true);
assert.throws(()=>quietOrbit.configure({falling:true}));quietOrbit.configure({zoom:4});quietOrbit.advance(.2);assert.ok(quietOrbit.observe().flight.r<80);

// The volume slider selects effective ray limits without quantizing the
// global request merely by entering and leaving the expensive preset.
const budget=fixture(),slider=budget.node('density');
const originalRange=[slider.min,slider.max,slider.step];
budget.configure({density:320000,scene:'grmhd3d'});
assert.equal(budget.observe().density,320000);
assert.equal(slider.value,slider.max);
assert.match(budget.node('density-value').textContent,/24,000.*64,000/);
budget.configure({scene:'quasar'});
assert.deepEqual([slider.min,slider.max,slider.step],originalRange);
assert.equal(slider.value,'320000');
budget.configure({scene:'grmhd3d'});
const requests=[];
for(let tick=Number(slider.min);tick<=Number(slider.max);tick+=Number(slider.step)){
 slider.value=String(tick);slider.fire('input');
 assert.equal(slider.value,String(tick));
 assert.equal(slider.getAttribute('aria-valuetext'),budget.node('density-value').textContent);
 requests.push(budget.observe().density);
}
assert.deepEqual(requests,[16000,128000,256000,384000]);
budget.configure({density:32000});
assert.equal(slider.value,slider.min);assert.equal(budget.observe().density,32000);
assert.throws(()=>budget.configure({density:3}));
budget.node('density-label').fire('dblclick');
assert.equal(budget.observe().density,128000);assert.match(slider.getAttribute('aria-valuetext'),/18,000.*44,000/);

const volume=fixture();Object.assign(volume.metrics,{latestSimulationTime:400,continuationStatus:'finite-3d',grmhdResolution:[96,64,32],grmhdFrames:21});
volume.configure({scene:'grmhd3d',paused:true});assert.equal(volume.observe().band,'radio');assert.equal(volume.observe().flight.r,40);
assert.equal(volume.node('restore-preset').hidden,false);assert.equal(volume.node('restore-preset').textContent,'重置三维场景');
for(const patch of [{model:'kerr',spin:.5},{band:'visible'},{charge:.2}]){
 const before=JSON.stringify(volume.state());assert.throws(()=>volume.configure(patch));assert.equal(JSON.stringify(volume.state()),before);
}
volume.configure({falling:true,paused:false,speed:3});volume.advance(12);
assert.equal(volume.observe().flight.stage,'inside');assert.equal(volume.observe().paused,true);
volume.node('restore-preset').fire('click');assert.equal(volume.state().time,0);assert.equal(volume.observe().flight.r,40);
volume.configure({paused:false});volume.advance(12);assert.equal(volume.observe().paused,true);near(volume.state().time,30);
const finiteEvent=JSON.stringify(volume.state());assert.throws(()=>volume.configure({zoom:12}),/超出三维计算历史/);assert.equal(JSON.stringify(volume.state()),finiteEvent);
volume.node('restore-preset').fire('click');assert.equal(volume.state().time,0);volume.configure({zoom:12});

console.log('PASS: production idle drift, pointer/native gesture lifetimes, reduced-motion and pause; preset select/customize/revert/restore, camera-only reset, exact entry, log zoom, per-parameter restore, tap-to-close and C toggle, GRMHD controls and atomic interface rejection; paused journey and range release refinement; exposure drag remains display-only; journey resume keeps its calibrated lens; orbital scene metric locks, pause/resume, replay and reduced motion.');
