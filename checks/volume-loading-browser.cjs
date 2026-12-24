// Drive the real 3D download through a throttled local server: progress must
// only advance, and cancelling must stop the transfer and restore the view.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const {engine,launch}=require('./browser.cjs');
const root=path.join(__dirname,'../dist'),output=path.join(__dirname,'../verification/volume-loading');
const types={'.html':'text/html; charset=utf-8','.js':'text/javascript','.css':'text/css','.json':'application/json','.wasm':'application/wasm'};
const manifest=JSON.parse(fs.readFileSync(path.join(root,'data/grmhd3d.json'),'utf8'));
const total=manifest.chunks.reduce((sum,chunk)=>sum+chunk.compressedBytes,0);

(async()=>{
 fs.mkdirSync(output,{recursive:true});
 // Bytes per second for each volume block. Pausing the source also exposes a
 // client that keeps reading after it was cancelled.
 let rate=24*2**20;const transfers=[];
 const server=http.createServer(async(request,response)=>{
  const name=decodeURIComponent(new URL(request.url,'http://localhost').pathname),file=path.join(root,name==='/'?'index.html':name);
  if(!file.startsWith(root)||!fs.existsSync(file)){response.writeHead(404).end();return;}
  const data=fs.readFileSync(file);
  response.writeHead(200,{'content-type':types[path.extname(file)]||'application/octet-stream','content-length':data.length,'cache-control':'no-store'});
  if(!/grmhd3d-\d+/.test(name)){response.end(data);return;}
  const transfer={name,sent:0,open:true};transfers.push(transfer);
  const closed=new Promise(resolve=>response.on('close',()=>{transfer.open=false;resolve();}));
  const step=2**18;
  for(let offset=0;offset<data.length&&transfer.open;offset+=step){
   const ready=response.write(data.subarray(offset,offset+step));transfer.sent=Math.min(data.length,offset+step);
   if(!ready)await Promise.race([closed,new Promise(resolve=>response.once('drain',resolve))]);
   if(Number.isFinite(rate))await new Promise(resolve=>setTimeout(resolve,step/rate*1000));
  }
  response.end();
 });
 await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const browser=await launch(),errors=[],report={browser:engine,version:browser.version()};
 try{
  const page=await browser.newPage({viewport:{width:390,height:844}});page.on('pageerror',error=>errors.push(error.message));
  await page.addInitScript(()=>{
   window.tools={};Object.defineProperty(document,'modelContext',{configurable:true,value:{registerTool(tool){tools[tool.name]=tool;}}});
  });
  await page.goto(`http://127.0.0.1:${server.address().port}/`);await page.waitForFunction(()=>window.tools?.get_observation);
  const observe=()=>page.evaluate(()=>tools.get_observation.execute({}));
  const configure=settings=>page.evaluate(value=>tools.configure_observation.execute(value),settings);
  const keys=['scene','model','spin','band','tilt','zoom','exposure','galaxy'],pick=view=>Object.fromEntries(keys.map(key=>[key,view[key]]));
  const progress=()=>page.evaluate(()=>({hidden:document.getElementById('load-progress').hidden,value:document.getElementById('load-bar').value,text:document.getElementById('load-amount').textContent,message:document.getElementById('flight-status').textContent}));
  assert.equal((await progress()).hidden,true);
  assert.match(await page.locator('#scene-choice option[value="grmhd3d"]').textContent(),new RegExp(`约 ${Math.round(total/2**20)} MiB`));
  await configure({scene:'quasar',tilt:21,zoom:1.5,exposure:1.4,galaxy:false});const before=pick(await observe());
  await configure({scene:'grmhd3d'});
  const values=[],messages=new Set();
  while(values.length<6){
   const sample=await progress();
   if(sample.value>(values.at(-1)??0)){values.push(sample.value);messages.add(sample.message);assert.equal(sample.hidden,false);assert.match(sample.text,/^\d+ \/ \d+ MiB$/);}
   assert.ok(sample.value>=(values.at(-1)??0),'Progress went backwards');
   await page.waitForTimeout(60);
  }
  // The live region stays on one sentence while the bar moves.
  assert.equal(messages.size,1);
  await page.screenshot({path:path.join(output,`${engine}-loading.png`)});
  const layout=await page.evaluate(()=>['load-progress','cancel-load','flight-status'].map(id=>document.getElementById(id).getBoundingClientRect().toJSON()));
  assert.ok(layout[0].left>=0&&layout[0].right<=390&&layout[1].height>=44&&layout[0].bottom<=layout[2].top,JSON.stringify(layout));
  await page.locator('#cancel-load').click();
  await page.waitForFunction(()=>document.getElementById('load-progress').hidden);
  assert.deepEqual(pick(await observe()),before);
  assert.match(await page.locator('#status').textContent(),/已取消/);
  await new Promise(resolve=>setTimeout(resolve,500));
  const stopped=transfers.map(transfer=>({...transfer}));
  assert.ok(stopped.every(transfer=>!transfer.open),'A block is still transferring');
  await new Promise(resolve=>setTimeout(resolve,1500));
  assert.deepEqual(transfers,stopped,'Requests continued after cancelling');
  report.cancelled={steps:values,requests:stopped.length,sent:stopped.reduce((sum,transfer)=>sum+transfer.sent,0),total};
  assert.ok(report.cancelled.sent<total/2);
  // A second visit starts over and finishes at full speed.
  rate=Infinity;await configure({scene:'grmhd3d'});
  await page.waitForFunction(()=>tools.get_observation.execute({}).render.dataStatus==='ready',null,{timeout:90000});
  await page.waitForFunction(()=>document.getElementById('load-progress').hidden);
  report.completed=(await observe()).render.dataProgress;assert.deepEqual(report.completed,{loaded:total,total});
  assert.deepEqual(errors,[]);console.log('Volume download progress and cancellation passed',JSON.stringify(report));
 }finally{fs.writeFileSync(path.join(output,`report-${engine}.json`),JSON.stringify({...report,errors},null,2));await browser.close();server.closeAllConnections();server.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
