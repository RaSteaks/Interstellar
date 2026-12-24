// Every ?v= token must equal the first 12 hex digits of the file it names.
// A stale token would leave visitors on an old script after deployment.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {createHash}=require('node:crypto');
const dist=path.join(__dirname,'../dist');
const files=fs.readdirSync(dist,{recursive:true}).map(String).filter(name=>/\.(html|js|css)$/.test(name));
const bad=[];let count=0;
for(const file of files){
 const text=fs.readFileSync(path.join(dist,file),'utf8');
 for(const [,ref,token] of text.matchAll(/["'(]([\w./-]+)\?v=([0-9a-f]+)/g)){
  // Runtime strings may be relative to the document or to the script itself.
  const target=[path.resolve(dist,path.dirname(file),ref),path.resolve(dist,ref)].find(name=>fs.existsSync(name));
  const actual=target&&createHash('sha256').update(fs.readFileSync(target)).digest('hex').slice(0,12);
  count++;if(actual!==token)bad.push(`${file}: ${ref} has ${token}, file is ${actual||'missing'}`);
 }
 // Page scripts and styles need a token at all, not merely a correct one.
 if(file.endsWith('.html'))for(const [,ref] of text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+\.(?:js|css)[^"]*)"/g)){
  if(!/\?v=[0-9a-f]{12}$/.test(ref))bad.push(`${file}: ${ref} has no content token`);
 }
}
assert.ok(count>0);assert.deepEqual(bad,[]);
console.log(`PASS: ${count} asset tokens match their files.`);
