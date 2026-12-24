// Verify the shared address on the real product page.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {engine,launch}=require('./browser.cjs');
const base=process.argv[2]||'http://127.0.0.1:8765';
const output=path.join(__dirname,'../verification/share');
const sharedKeys=['scene','model','spin','charge','band','display','observer','look','tilt','zoom','exposure','galaxy'];

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const browser=await launch(),errors=[],report={browser:engine,version:browser.version(),links:[]};
 const context=await browser.newContext({viewport:{width:1000,height:720}});
 await context.addInitScript(()=>{
  window.tools={};Object.defineProperty(document,'modelContext',{configurable:true,value:{registerTool(tool){tools[tool.name]=tool;}}});
  // Headless engines differ in clipboard permission; only the write is replaced.
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copied=text;}}});
  const draw=WebGL2RenderingContext.prototype.drawArrays;
  WebGL2RenderingContext.prototype.drawArrays=function(...args){
   draw.apply(this,args);
   if(this.canvas.id!=='cosmos'||this.getParameter(this.FRAMEBUFFER_BINDING)!==null)return;
   window.composite=true;
  };
 });
 const open=async hash=>{
  const page=await context.newPage();page.on('pageerror',error=>errors.push(error.message));
  await page.goto(base+'/dist/'+hash);await page.waitForFunction(()=>window.composite);return page;
 };
 const observe=page=>page.evaluate(()=>tools.get_observation.execute({}));
 const configure=(page,settings)=>page.evaluate(value=>tools.configure_observation.execute(value),settings);
 const pick=view=>Object.fromEntries(sharedKeys.map(key=>[key,view[key]]));
 try{
  const page=await open('');
  assert.equal(new URL(page.url()).hash,'');
  await page.evaluate(()=>{document.getElementById('control-shell').open=true;document.getElementById('imaging-group').open=true;});
  // Address written by the page, copied by the button, opened in a new page.
  await configure(page,{scene:'stellar',band:'bolometric',tilt:-31,zoom:2.4,yaw:.71,exposure:1.5,galaxy:false});
  await page.waitForFunction(()=>location.hash.includes('scene=stellar'));
  await page.locator('#copy-link').click();
  await page.waitForFunction(()=>document.getElementById('status').textContent.includes('已复制'));
  const link=await page.evaluate(()=>window.copied);assert.equal(link,page.url());
  const other=await open(new URL(link).hash);
  assert.deepEqual(pick(await observe(other)),pick(await observe(page)));
  await other.waitForTimeout(600);assert.equal(other.url(),link);
  report.links.push(new URL(link).hash);
  // Editing the address in place restores everything the new link leaves out.
  await other.evaluate(()=>{location.hash='#scene=m87';});
  await other.waitForFunction(()=>tools.get_observation.execute({}).scene==='m87');
  const restored=await observe(other);assert.equal(restored.exposure,1);assert.equal(restored.galaxy,true);
  await other.close();
  const damaged=await open('#scene=quasar&tilt=22&zoom=99&band=gamma'),view=await observe(damaged);
  assert.deepEqual([view.scene,view.tilt,view.zoom,view.band],['quasar',22,1,'visible']);
  await damaged.setViewportSize({width:320,height:568});await damaged.waitForTimeout(300);
  await damaged.evaluate(()=>{document.getElementById('control-shell').open=true;document.getElementById('imaging-group').open=true;});
  const layout=await damaged.evaluate(()=>['copy-link'].map(id=>{const e=document.getElementById(id);e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {left:r.left,right:r.right,height:r.height,fits:e.scrollWidth<=e.clientWidth};}));
  for(const item of layout)assert.ok(item.left>=0&&item.right<=320&&item.fits&&item.height>=40,JSON.stringify(layout));
  await damaged.waitForTimeout(300);
  await damaged.screenshot({path:path.join(output,`${engine}-narrow.png`)});
  report.layout=layout;assert.deepEqual(errors,[]);
  console.log('Shared link passed',JSON.stringify(report));
 }finally{fs.writeFileSync(path.join(output,`report-${engine}.json`),JSON.stringify({...report,errors},null,2));await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
