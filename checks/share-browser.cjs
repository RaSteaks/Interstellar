// Verify the saved PNG and the shared address on the real product page. The
// reference pixels are read back in the same task as the composite that made
// them, because the drawing buffer is not preserved afterwards.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const path=require('node:path');
const {engine,launch}=require('./browser.cjs');
const base=process.argv[2]||'http://127.0.0.1:8765';
const output=path.join(__dirname,'../verification/share');
const sharedKeys=['scene','model','spin','charge','band','display','observer','look','tilt','zoom','exposure','galaxy'];

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 const browser=await launch(),errors=[],report={browser:engine,version:browser.version(),images:[],links:[]};
 const context=await browser.newContext({viewport:{width:1000,height:720},acceptDownloads:true});
 await context.addInitScript(()=>{
  window.tools={};Object.defineProperty(document,'modelContext',{configurable:true,value:{registerTool(tool){tools[tool.name]=tool;}}});
  // Headless engines differ in clipboard permission; only the write is replaced.
  Object.defineProperty(navigator,'clipboard',{configurable:true,value:{writeText:async text=>{window.copied=text;}}});
  const draw=WebGL2RenderingContext.prototype.drawArrays;
  WebGL2RenderingContext.prototype.drawArrays=function(...args){
   draw.apply(this,args);
   if(this.canvas.id!=='cosmos'||this.getParameter(this.FRAMEBUFFER_BINDING)!==null)return;
   const width=this.drawingBufferWidth,height=this.drawingBufferHeight,data=new Uint8Array(width*height*4);
   this.readPixels(0,0,width,height,this.RGBA,this.UNSIGNED_BYTE,data);window.composite={width,height,data};
  };
  // Freeze the reference with the export: playback composites again at once.
  const blob=HTMLCanvasElement.prototype.toBlob;
  HTMLCanvasElement.prototype.toBlob=function(...args){window.exported=window.composite;return blob.apply(this,args);};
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
  const cases=[
   {name:'playing',settings:{scene:'afterglow'}},
   {name:'paused',settings:{scene:'quasar',paused:true}},
   {name:'stokes',settings:{scene:'quasar',display:'linear',paused:true}}
  ];
  for(const {name,settings} of cases){
   await configure(page,settings);
   await page.waitForFunction(paused=>{const r=tools.get_observation.execute({}).render;return paused?r.progressiveSamples===r.progressiveTarget:r.composites>3;},settings.paused===true,{timeout:60000});
   // A settled view no longer composites, so this also covers a forced one.
   if(settings.paused)await page.waitForTimeout(300);
   const [download]=await Promise.all([page.waitForEvent('download',{timeout:30000}),page.locator('#save-image').click()]);
   const file=path.join(output,`${engine}-${name}.png`);await download.saveAs(file);
   const bytes=fs.readFileSync(file).toString('base64');
   const result=await page.evaluate(async source=>{
    const image=new Image();image.src='data:image/png;base64,'+source;await image.decode();
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const view=canvas.getContext('2d');view.drawImage(image,0,0);
    const {width,height,data}=window.exported,saved=view.getImageData(0,0,image.width,image.height).data;
    let largest=0,light=0;
    if(image.width===width&&image.height===height)for(let y=0;y<height;y++)for(let x=0;x<width;x++)for(let c=0;c<3;c++){
     const value=saved[(y*width+x)*4+c];light+=value;largest=Math.max(largest,Math.abs(value-data[((height-1-y)*width+x)*4+c]));
    }
    return {width:image.width,height:image.height,expected:[width,height],largest,meanLight:light/(width*height*3)};
   },bytes);
   report.images.push({name,file:download.suggestedFilename(),...result});
   assert.match(download.suggestedFilename(),new RegExp(`^interstellar-${settings.scene}-t\\d+\\.png$`));
   assert.deepEqual([result.width,result.height],result.expected);
   assert.ok(result.largest<=1,`${name}: saved pixels differ by ${result.largest}`);
   assert.ok(result.meanLight>.5,`${name}: saved image is blank`);
  }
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
  const layout=await damaged.evaluate(()=>['save-image','copy-link'].map(id=>{const e=document.getElementById(id);e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {left:r.left,right:r.right,height:r.height,fits:e.scrollWidth<=e.clientWidth};}));
  for(const item of layout)assert.ok(item.left>=0&&item.right<=320&&item.fits&&item.height>=40,JSON.stringify(layout));
  await damaged.waitForTimeout(300);
  await damaged.screenshot({path:path.join(output,`${engine}-narrow.png`)});
  report.layout=layout;assert.deepEqual(errors,[]);
  console.log('Saved image and shared link passed',JSON.stringify(report));
 }finally{fs.writeFileSync(path.join(output,`report-${engine}.json`),JSON.stringify({...report,errors},null,2));await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
