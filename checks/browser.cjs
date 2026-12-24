// Shared launch for the browser checks. SIMULATION_BROWSER selects WebKit
// (default), Firefox or Chromium, always headless and isolated.
const assert=require('node:assert/strict');
const playwright=require(process.env.PLAYWRIGHT_MODULE||'playwright');
const engine=process.env.SIMULATION_BROWSER||'webkit';
assert.ok(['webkit','firefox','chromium'].includes(engine),'Use headless WebKit, Firefox or Chromium');

async function launch(){
 if(engine!=='chromium')return playwright[engine].launch({headless:true});
 // Headless Chromium otherwise falls back to a software rasterizer, whose
 // images and timings say nothing about the GPU path under test.
 const args=['--enable-gpu','--ignore-gpu-blocklist'];
 if(process.platform==='darwin')args.push('--use-angle=metal');
 const browser=await playwright.chromium.launch({headless:true,args});
 try{
  const page=await browser.newPage();
  const renderer=await page.evaluate(()=>{
   const gl=document.createElement('canvas').getContext('webgl2'),info=gl?.getExtension('WEBGL_debug_renderer_info');
   return info?gl.getParameter(info.UNMASKED_RENDERER_WEBGL):'none';
  });
  await page.close();
  assert.ok(renderer!=='none'&&!/swiftshader|llvmpipe|software/i.test(renderer),'Chromium has no hardware WebGL2: '+renderer);
 }catch(error){await browser.close();throw error;}
 return browser;
}
module.exports={playwright,engine,launch};
