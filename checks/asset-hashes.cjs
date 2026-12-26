// Every ?v= token must equal the first 12 hex digits of the file it names.
// A stale token would leave visitors on an old script after deployment.
const fs=require('node:fs');
const path=require('node:path');
const assert=require('node:assert/strict');
const {gunzipSync}=require('node:zlib');
const {createHash}=require('node:crypto');
const digest=bytes=>createHash('sha256').update(bytes).digest('hex').slice(0,12);
const dist=path.join(__dirname,'../dist');
const files=fs.readdirSync(dist,{recursive:true}).map(String).filter(name=>/\.(html|js|css)$/.test(name));
const bad=[],tokened=new Set();let count=0;
for(const file of files){
 const text=fs.readFileSync(path.join(dist,file),'utf8');
 for(const [,ref,token] of text.matchAll(/["'(]([\w./-]+)\?v=([0-9a-f]+)/g)){
  // Runtime strings may be relative to the document or to the script itself.
  const target=[path.resolve(dist,path.dirname(file),ref),path.resolve(dist,ref)].find(name=>fs.existsSync(name));
  const actual=target&&digest(fs.readFileSync(target));
  if(target)tokened.add('/'+path.relative(dist,target).split(path.sep).join('/'));
  count++;if(actual!==token)bad.push(`${file}: ${ref} has ${token}, file is ${actual||'missing'}`);
 }
 // Page scripts and styles need a token at all, not merely a correct one.
 if(file.endsWith('.html'))for(const [,ref] of text.matchAll(/<(?:script|link)\b[^>]*?\b(?:src|href)="([^"]+\.(?:js|css)[^"]*)"/g)){
  if(!/\?v=[0-9a-f]{12}$/.test(ref))bad.push(`${file}: ${ref} has no content token`);
 }
}
assert.ok(count>0);assert.deepEqual(bad,[]);

// A year-long cache is safe only for URLs that change with their content.
// Wildcards would also cover missing files and keep their 404 for a year.
const lasting=[];let rule='';
for(const line of fs.readFileSync(path.join(dist,'_headers'),'utf8').split('\n')){
 if(/^\S/.test(line)&&line[0]!=='#')rule=line.trim();
 else if(/^\s+cache-control:.*immutable/i.test(line))lasting.push(rule);
}
const lasts=new Set(['/data/afterglow-mri.bin',...tokened]); // plasma.js builds the first token from the manifest.
for(const file of fs.readdirSync(path.join(dist,'data'))){
 // The 3D volumes are named after their uncompressed content.
 const hash=file.match(/-([0-9a-f]{12})\.bin\.gz$/)?.[1];if(!hash)continue;
 assert.equal(digest(gunzipSync(fs.readFileSync(path.join(dist,'data',file)))),hash,file);
 lasts.add('/data/'+file);
}
assert.deepEqual(lasting.sort(),[...lasts].sort(),'_headers must keep exactly the fingerprinted files');
console.log(`PASS: ${count} asset tokens match their files; ${lasting.length} files are cached by fingerprint.`);
