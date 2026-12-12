// Check the shipped optical MRI volume against its native Athena++ input.
const assert=require('node:assert/strict');
const crypto=require('node:crypto');
const fs=require('node:fs');
const path=require('node:path');
const root=path.join(__dirname,'..'),folder=path.join(root,'dist/data');
const input=fs.readFileSync(path.join(root,'tools/grmhd3d/athinput.afterglow'));
const metadata=JSON.parse(fs.readFileSync(path.join(folder,'afterglow-mri.json')));
const data=fs.readFileSync(path.join(folder,'afterglow-mri.bin'));
const hash=bytes=>crypto.createHash('sha256').update(bytes).digest('hex');
assert.equal(metadata.solver,'Athena++');
assert.equal(metadata.commit,'053bc738d5c85dac717326b4338b34c7db4e715d');
assert.equal(metadata.problem,'hgb');
assert.equal(metadata.inputSha256,hash(input));
assert.equal(metadata.sha256,hash(data));
assert.equal(metadata.bytes,data.length);
assert.equal(metadata.packing,'time,z,x,y,RG8');
assert.deepEqual(metadata.channels,['heating proxy / 3','relative density / 3']);

function meshSize(section){
 const mesh=input.toString().split('<'+section+'>')[1].split('<')[0];
 return [1,2,3].map(axis=>Number(mesh.match(new RegExp('^nx'+axis+'\\s*=\\s*(\\d+)','m'))[1]));
}
assert.deepEqual(metadata.resolution,meshSize('mesh'));
const [nr,np,nz]=metadata.resolution,layers=metadata.layers,times=metadata.times;
// Shader addressing uses 31 frames of eight z slices in one 248-deep 3D texture.
assert.equal(layers,8);assert.equal(times.length,31);
assert.equal(nz%layers,0,'Vertical groups must cover the native box');
assert.ok(times.every((t,i)=>Number.isFinite(t)&&(i===0||t>times[i-1])),'Invalid MRI time sequence');
const ringBytes=2*np,layerBytes=nr*ringBytes,frameBytes=layers*layerBytes;
assert.equal(data.length,times.length*frameBytes,'Truncated or mispacked RG8 volume');

// The native executable and VTK blocks are not web assets. Check the
// provenance inventory here; the generator hashes the original files.
const blockCount=meshSize('meshblock').reduce((count,n)=>count/n,nr*np*nz);
assert.equal(metadata.blockSha256.length,times.length);
for(const blocks of metadata.blockSha256)assert.equal(blocks.length,blockCount);
for(const digest of [metadata.binarySha256,metadata.historySha256,...metadata.blockSha256.flat()])assert.match(digest,/^[a-f0-9]{64}$/);

const pressure=metadata.magneticPressure,stress=metadata.maxwellStress;
assert.equal(pressure.length,times.length);assert.equal(stress.length,times.length);
assert.ok(metadata.initialMagneticPressure>0&&pressure.every(p=>Number.isFinite(p)&&p>metadata.initialMagneticPressure),'Missing magnetic amplification');
// |Bx By| <= (Bx² + By² + Bz²)/2 also holds after volume averaging.
assert.ok(stress.every((s,i)=>Number.isFinite(s)&&Math.abs(s)<=pressure[i]),'Maxwell stress exceeds magnetic pressure');
assert.ok(stress.reduce((a,b)=>a+b,0)>0,'No net outward angular momentum transport');
assert.ok(metadata.maxRelativeMassDrift>=0&&metadata.maxRelativeMassDrift<=1e-4,'Excessive mass drift');

// The two RG8 factors span [0,3]. Ring means must be one to within half
// a quantisation step, including at each height and time independently.
const unity=255/3;
for(const [channel,name] of ['heating','density'].entries()){
 let azimuth=0,vertical=0,temporal=0,maxError=0;
 for(let base=channel;base<data.length;base+=ringBytes){
  let sum=0;
  for(let p=0;p<np;p++){
   const i=base+2*p,value=data[i];
   sum+=value;
   azimuth+=(value-unity)**2;
   if(i%frameBytes>=layerBytes)vertical+=(value-data[i-layerBytes])**2;
   if(i>=frameBytes)temporal+=(value-data[i-frameBytes])**2;
  }
  maxError=Math.max(maxError,Math.abs(sum/np-unity));
 }
 assert.ok(maxError<=.5,name+' annular mean drifted by '+maxError/unity);
 // A replicated sheet or frozen snapshot must fail even with valid hashes.
 // Require RMS differences larger than a single code step on each axis.
 const samples=data.length/2;
 const rms={azimuth:Math.sqrt(azimuth/samples),vertical:Math.sqrt(vertical/(samples*(layers-1)/layers)),temporal:Math.sqrt(temporal/(samples*(times.length-1)/times.length))};
 for(const [axis,value] of Object.entries(rms))assert.ok(value>1,name+' lacks resolved '+axis+' variation');
 console.log(name,{maxMeanError:maxError/unity,rmsCodeSteps:rms});
}
console.log('PASS: Athena++ input, optical MRI data integrity, normalisation and spatiotemporal variation.');
