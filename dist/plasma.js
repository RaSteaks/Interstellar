"use strict";

(() => {
  const c=2.99792458e10,e=4.80320471257e-10,me=9.1093837139e-28;
  const dataBase=typeof document!=="undefined"&&document.currentScript?.src?new URL("./data/",document.currentScript.src).href:"./data/";
  const moduleUrl=typeof document!=="undefined"?document.currentScript?.src:null;
  const identity=()=>Array.from({length:4},(_,i)=>Array.from({length:4},(_,j)=>Number(i===j)));
  const multiply=(a,b)=>a.map(row=>b[0].map((_,j)=>row.reduce((s,v,k)=>s+v*b[k][j],0)));
  function besselK(order,x) {
    // Integral representation of K_n(x); no small-temperature asymptote is
    // silently substituted into the Faraday coefficients.
    const upper=Math.acosh(1+45/x),n=256,h=upper/n;
    const f=t=>Math.exp(-x*Math.cosh(t))*Math.cosh(order*t);
    let sum=f(0)+f(upper);for(let i=1;i<n;i++)sum+=(i%2?4:2)*f(i*h);return sum*h/3;
  }
  function besselTable(count=384) {
    const data=new Float32Array(count*4);
    for(let i=0;i<count;i++){const theta=10**(-1.3+5.3*i/(count-1)),x=1/theta;data.set([besselK(0,x),besselK(1,x),besselK(2,x),theta],i*4);}return data;
  }
  function velocityTexture(records,metadata) {
    const n=records.length/12,data=new Float32Array(n*4),a=metadata.spin,nr=metadata.resolution[0],nt=metadata.resolution[1];
    for(let i=0;i<n;i++){
      const cell=i%(nr*nt),radial=Math.floor(cell/nt),polar=cell%nt,r=Math.exp(metadata.radialStart+(radial+.5)*metadata.radialStep),x=(polar+.5)/nt;
      const theta=metadata.axisymmetric===false?metadata.polarMinimum+x*(metadata.polarMaximum-metadata.polarMinimum):Math.PI*x+.5*metadata.thetaSlope*Math.sin(2*Math.PI*x),st=Math.sin(theta),ct=Math.cos(theta),f=2*r/(r*r+a*a*ct*ct),root=Math.sqrt(1+f),at=i*12;
      const ut=records[at+4],ur=records[at+5],uth=records[at+6],uph=records[at+7],gamma=ut/root;
      const spatial=[ur*st+uth*r*ct-uph*a*st,uth*a*ct+uph*r*st,ur*ct-uth*r*st];
      const v=[spatial[0]/gamma+f*st/root,spatial[1]/gamma,spatial[2]/gamma+f*ct/root],along=v[0]*st+v[2]*ct;
      // Interpolate bounded Eulerian orthonormal 3-velocities, not four-vectors
      // belonging to different metric points. Convex interpolation preserves
      // subluminality even across fast, strongly curved GRMHD cells.
      data.set([v[0]+(root-1)*st*along,v[1],v[2]+(root-1)*ct*along,gamma],i*4);
    }
    return data;
  }
  function thermalCoefficients(n,b,theta,frequency,cosPitch) {
    if(n<=0||b<=0)return {j:[0,0,0,0],alpha:[0,0,0,0],rho:[0,0,0]};
    const sin=Math.sqrt(Math.max(1e-12,1-cosPitch*cosPitch)),nuB=e*b/(2*Math.PI*me*c),thetaSafe=Math.max(.051,theta);
    const k0=besselK(0,1/thetaSafe),k1=besselK(1,1/thetaSafe),k2=besselK(2,1/thetaSafe);
    const x=Math.max(1e-15,frequency/(1.5*nuB*thetaSafe**2*sin)),v=Math.cbrt(x),exp=Math.exp(-1.8899*v);
    // Dexter (2016), equations 93–101, 136, 145–147. The emissivity
    // fits retain their stated ultrarelativistic-domain limitations.
    const common=n*e*e*frequency/(Math.sqrt(3)*c*k2);
    const ii=2.5651*(1+1.92/v+.9977/(v*v))*exp,iq=2.5651*(1+.932/v+.4998/(v*v))*exp;
    const iv=(1.8138/x+3.423/(v*v)+.02955/Math.sqrt(x)+2.0377/v)*exp;
    const j=theta<.05?[0,0,0,0]:[common*ii,common*iq,0,common*4*cosPitch/(3*sin*thetaSafe)*iv];
    const h=6.62607015e-27,k=1.380649e-16,xx=h*frequency/(k*thetaSafe*5.92989658e9);
    const blackbody=2*h*frequency**3/(c*c*Math.expm1(xx));
    const alpha=j.map(v=>v/Math.max(1e-300,blackbody));
    const X=Math.sqrt(2*Math.sqrt(2)/3*1000/x);
    let fm=2.011*Math.exp(-(X**1.035)/4.7)-Math.cos(X/2)*Math.exp(-Math.sqrt(X)/2.73)-.011*Math.exp(-X/47.2);
    // Match the GPU weak-field limit without multiplying an inverse-power
    // infinity by a blend that has rounded to zero.
    const blend=.5*(1+Math.tanh(10*Math.log(Math.max(X,1e-300)/120)));
    if(blend>0)fm+=(.011*Math.exp(-X/47.2)-2**(-1/3)/3**(23/6)*1e4*Math.PI*X**(-8/3))*blend;
    const rq=n*e*e*nuB**2*sin*sin/(me*c*frequency**3)*fm*(k1/k2+6*thetaSafe);
    const rv=2*n*e*e*nuB*cosPitch/(me*c*frequency**2)*(k0-.4379*Math.log(1+.001858*X**1.503))/k2;
    return {j,alpha,rho:[rq,0,rv]};
  }
  function attenuation(alpha,polar,rho,distance) {
    // Work in optical depths so very small cgs coefficients do not underflow
    // when their powers appear in the matrix polynomial.
    alpha*=distance;polar=polar.map(x=>x*distance);rho=rho.map(x=>x*distance);distance=1;
    const [aq,au,av]=polar,[rq,ru,rv]=rho;
    // With no dichroism, gray extinction commutes with pure Faraday rotation.
    // Rodrigues' formula avoids a degenerate eigenvalue and powers of a large
    // unnormalized generator while preserving the full Q/U/V transfer.
    if(polar.every(x=>x===0)){
      const phase=Math.hypot(...rho),base=Math.exp(-alpha),id=identity();if(phase===0)return id.map(row=>row.map(x=>base*x));
      const [x,y,z]=rho.map(v=>v/phase),axis=[[0,0,0,0],[0,0,-z,y],[0,z,0,-x],[0,-y,x,0]],axis2=multiply(axis,axis),si=Math.sin(phase),co=2*Math.sin(phase/2)**2;
      return id.map((row,i)=>row.map((v,j)=>base*(v+si*axis[i][j]+co*axis2[i][j])));
    }
    const J=[[0,-aq,-au,-av],[-aq,0,-rv,ru],[-au,rv,0,-rq],[-av,-ru,rq,0]],J2=multiply(J,J),J3=multiply(J2,J);
    const d=polar.reduce((s,x)=>s+x*x,0)-rho.reduce((s,x)=>s+x*x,0),b=polar.reduce((s,x,i)=>s+x*rho[i],0),root=Math.hypot(d,2*b);
    // Rationalize the smaller eigenvalue: root+d loses all significant digits
    // in Faraday-dominated cells, even when absorption is physically nonzero.
    const l1Squared=d>=0?(root+d)/2:2*b*b/Math.max(1e-300,root-d),l2Squared=d<0?(root-d)/2:2*b*b/Math.max(1e-300,root+d);
    const l1=Math.sqrt(Math.max(0,l1Squared)),l2=Math.sqrt(Math.max(0,l2Squared)),den=l1*l1+l2*l2,base=Math.exp(-alpha*distance);
    const id=identity();
    if(den<1e-30)return id.map((row,i)=>row.map((v,j)=>base*(v+distance*J[i][j]+distance**2/2*J2[i][j]+distance**3/6*J3[i][j])));
    // Closed matrix exponential of the Lorentz-generator part of the Stokes
    // matrix. Decaying exponentials prevent overflow in optically thick cells.
    const plus=Math.exp(-(alpha-l1)*distance),minus=Math.exp(-(alpha+l1)*distance),ch=(plus+minus)/2;
    const sh=l1>1e-16?(plus-minus)/(2*l1):base*distance,co=base*Math.cos(l2*distance),si=l2>1e-16?base*Math.sin(l2*distance)/l2:base*distance;
    const coefficients=[(l2*l2*ch+l1*l1*co)/den,(l2*l2*sh+l1*l1*si)/den,(ch-co)/den,(sh-si)/den];
    return id.map((row,i)=>row.map((v,j)=>coefficients[0]*v+coefficients[1]*J[i][j]+coefficients[2]*J2[i][j]+coefficients[3]*J3[i][j]));
  }
  // The published 3D volume is a rendering encoding with two bytes per value;
  // tools/generate-grmhd3d.py writes it. The shader removes the same scales.
  const VOLUME_VALUES=10,LOG_RESIDUAL=4096;
  const volumeScales=Object.freeze({field:65536,velocity:32768,residual:LOG_RESIDUAL});
  const cachedSimulations=new Map();
  // The optical disk uses dimensionless perturbations from a local shearing
  // box. Keep them independent of the global GRMHD movie and its time limits.
  let turbulence;
  async function readTurbulence(){
    const manifest=await fetch(dataBase+"afterglow-mri.json");
    if(!manifest.ok)throw new Error("MRI manifest request failed");
    const info=await manifest.json();
    const [width,height,depth]=[96,48,8*31];
    if(info.packing!=="time,z,x,y,RG8"||info.layers!==8||info.times?.length!==31||
       info.resolution?.[0]!==height||info.resolution?.[1]!==width||info.bytes!==width*height*depth*2||
       !/^[a-f0-9]{64}$/.test(info.sha256))throw new Error("Invalid MRI volume layout");
    if(!globalThis.crypto?.subtle)throw new Error("MRI integrity check requires HTTPS or localhost");
    const response=await fetch(dataBase+"afterglow-mri.bin?v="+info.sha256.slice(0,12));
    if(!response.ok)throw new Error("MRI data request failed");
    const bytes=new Uint8Array(await response.arrayBuffer());
    if(bytes.byteLength!==info.bytes)throw new Error("Incomplete MRI volume");
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)),x=>x.toString(16).padStart(2,"0")).join("");
    if(digest!==info.sha256)throw new Error("MRI volume integrity mismatch");
    return {width,height,depth,bytes};
  }
  function loadTurbulence(){
    turbulence??=readTurbulence().catch(error=>{turbulence=null;throw error;});
    return turbulence;
  }
  async function readSimulationMetadata(dataset,signal) {
    const metadataResponse=await fetch(dataBase+dataset+".json",{signal});
    if(!metadataResponse.ok)throw new Error("GRMHD data request failed");
    const metadata=await metadataResponse.json();
    const dimensions=dataset==="grmhd3d"?3:2,values=dimensions===3?VOLUME_VALUES:12,width=dimensions===3?2:4;
    if(!metadata||typeof metadata!=="object"||!Array.isArray(metadata.resolution)||metadata.resolution.length!==dimensions||!metadata.resolution.every(value=>Number.isInteger(value)&&value>1)||!Array.isArray(metadata.times)||metadata.times.length<2||!metadata.times.every((value,i)=>Number.isFinite(value)&&(i===0||value>metadata.times[i-1]))||!Array.isArray(metadata.components)||metadata.components.length!==values||!Number.isFinite(metadata.radialStart)||!(metadata.radialStep>0)||!Number.isFinite(metadata.spin)||!(metadata.adiabaticIndex>1&&metadata.adiabaticIndex<=2)||metadata.bytes!==metadata.resolution.reduce((a,b)=>a*b,1)*metadata.times.length*values*width)throw new Error("Invalid GRMHD metadata");
    if(dimensions===3&&(metadata.axisymmetric!==false||!(metadata.polarMinimum>=0)||!(metadata.polarMaximum>metadata.polarMinimum)||metadata.polarMaximum>Math.PI||!Number.isFinite(metadata.phiMinimum)))throw new Error("Invalid three-dimensional GRMHD coordinates");
    if(dimensions===3&&(!Number.isFinite(metadata.observationStart)||metadata.observationStart<metadata.times[0]||metadata.observationStart>metadata.times[metadata.times.length-1]))throw new Error("Invalid GRMHD observation window");
    const encoding=metadata.encoding;
    if(dimensions===3&&(encoding?.fieldScale!==volumeScales.field||encoding.velocityScale!==volumeScales.velocity||!Number.isInteger(encoding.blockFrames)||encoding.blockFrames<1||
       encoding.logRanges?.length!==2||!encoding.logRanges.every(range=>range.length===2&&range.every(Number.isFinite)&&range[1]>range[0])))throw new Error("Unsupported GRMHD volume encoding");
    return metadata;
  }
  async function readSimulationRecords(dataset,metadata,signal,onProgress) {
    if(!globalThis.DecompressionStream)throw new Error("This browser cannot decompress the GRMHD movie");
    // SubtleCrypto exists only in secure contexts; without this check a plain-http
    // preview fails with a TypeError that reads like a corrupt movie.
    if(!globalThis.crypto?.subtle)throw new Error("Checking the GRMHD movie hash needs a secure context (https or localhost)");
    const readBlock=async file=>{
      const response=await fetch(dataBase+file,{signal});if(!response.ok)throw new Error("GRMHD data request failed");
      return response.body.pipeThrough(new DecompressionStream("gzip"));
    };
    let buffer;
    if(dataset==="grmhd3d"&&Array.isArray(metadata.chunks)){
      buffer=new ArrayBuffer(metadata.bytes);const destination=new Uint8Array(buffer);let offset=0,received=0,reported=0;
      // Decoded bytes scaled to the compressed size keep the count exact at
      // every block boundary, whatever encoding the server adds in transit.
      const total=metadata.chunks.reduce((sum,chunk)=>sum+chunk.compressedBytes,0);
      for(const chunk of metadata.chunks){
        if(!/^grmhd3d-\d+-[0-9a-f]{12}\.bin\.gz$/.test(chunk.file)||chunk.offset!==offset||!Number.isInteger(chunk.bytes)||chunk.bytes<=0||offset+chunk.bytes>metadata.bytes)throw new Error("Invalid GRMHD chunk manifest");
        const block=destination.subarray(offset,offset+chunk.bytes),reader=(await readBlock(chunk.file)).getReader();
        let filled=0;
        for(let part=await reader.read();!part.done;part=await reader.read()){
          if(filled+part.value.length>chunk.bytes)throw new Error("Oversized GRMHD chunk");
          block.set(part.value,filled);filled+=part.value.length;
          const loaded=received+filled/chunk.bytes*chunk.compressedBytes;
          if(loaded-reported>=2**20||filled===chunk.bytes){reported=loaded;onProgress?.({loaded,total});}
        }
        if(filled!==chunk.bytes)throw new Error("Incomplete GRMHD chunk");
        const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",block)),x=>x.toString(16).padStart(2,"0")).join("");
        if(digest!==chunk.sha256)throw new Error("GRMHD chunk integrity mismatch");
        offset+=chunk.bytes;received+=chunk.compressedBytes;
      }
      if(offset!==metadata.bytes)throw new Error("Incomplete GRMHD chunk manifest");
    }else buffer=await new Response(await readBlock(dataset+".f32.gz")).arrayBuffer();
    if(buffer.byteLength!==metadata.bytes)throw new Error("Incomplete GRMHD movie");
    const digest=Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",buffer)),x=>x.toString(16).padStart(2,"0")).join("");
    if(digest!==metadata.sha256)throw new Error("GRMHD movie integrity mismatch");
    return dataset==="grmhd3d"?{metadata,fields:volumeFields(new Uint8Array(buffer),metadata)}:{metadata,records:new Float32Array(buffer)};
  }
  // Nearest half float, ties to even, for finite values inside its range.
  // Returns the bit pattern and the value it stands for.
  function toHalf(value){
    const size=Math.abs(value);let exponent=15;
    while(exponent>-14&&size<2**exponent)exponent--;
    const scaled=size*2**(10-exponent),floor=Math.floor(scaled),rest=scaled-floor;
    const digits=floor+Number(rest>.5||(rest===.5&&floor%2===1));
    // Normal digits include the implicit leading bit, which adds one exponent
    // step; carries and subnormals then fall into place.
    return {bits:(value<0?0x8000:0)|((exponent+14<<10)+digits),value:Math.sign(value)*digits*2**(exponent-10)};
  }
  // Rebuild three RGBA16F textures: [log rho, log u, b^2, rest of log rho],
  // [velocity xyz, rest of log u] and the contravariant field b^mu. A half
  // alone is too coarse for the logarithms, so each keeps a scaled remainder
  // in a spare channel. The sum is linear and survives texture filtering.
  function volumeFields(bytes,metadata){
    const cells=metadata.resolution.reduce((a,b)=>a*b,1),frames=metadata.times.length,{blockFrames,logRanges}=metadata.encoding;
    const [fluid,velocity,magnetic]=[0,1,2].map(()=>new Uint16Array(cells*frames*4));
    const tables=logRanges.map(([low,high])=>{
      const main=new Uint16Array(65536),rest=new Uint16Array(65536);
      for(let i=0;i<65536;i++){
        const value=low+i*(high-low)/65535,rounded=toHalf(value);
        main[i]=rounded.bits;rest[i]=toHalf((value-rounded.value)*LOG_RESIDUAL).bits;
      }
      return {main,rest};
    });
    const targets=[[fluid,2],[velocity,0],[velocity,1],[velocity,2],[magnetic,0],[magnetic,1],[magnetic,2],[magnetic,3]];
    for(let frame=0;frame<frames;frame+=blockFrames){
      const count=Math.min(blockFrames,frames-frame)*cells,first=frame*cells,start=first*VOLUME_VALUES*2;
      for(let k=0;k<VOLUME_VALUES;k++){
        const high=start+k*count*2,low=high+count;
        if(k<2){
          const {main,rest}=tables[k],other=k?velocity:fluid;
          for(let i=0,to=first*4;i<count;i++,to+=4){
            const code=bytes[high+i]<<8|bytes[low+i];fluid[to+k]=main[code];other[to+3]=rest[code];
          }
        }else{
          const [target,channel]=targets[k-2];
          for(let i=0,to=first*4+channel;i<count;i++,to+=4)target[to]=bytes[high+i]<<8|bytes[low+i];
        }
      }
    }
    return [fluid,velocity,magnetic];
  }
  // Split interleaved snapshots without allocating a view for every cell.
  function simulationFields(records,metadata){
    const velocity=velocityTexture(records,metadata);
    const fluid=new Float32Array(velocity.length),magnetic=new Float32Array(velocity.length);
    for(let from=0,to=0;from<records.length;from+=12,to+=4){
      for(let c=0;c<4;c++){
        fluid[to+c]=records[from+c];
        magnetic[to+c]=records[from+8+c];
      }
    }
    return [fluid,velocity,magnetic];
  }
  async function readVolume(metadata,signal,onProgress){
    if(!moduleUrl||typeof Worker!=="function")return readSimulationRecords("grmhd3d",metadata,signal,onProgress);
    const worker=new Worker(new URL("./grmhd3d-loader.js?v=70e07e92aa56",moduleUrl));
    let cancel;
    try{
      return await new Promise((resolve,reject)=>{
        cancel=()=>reject(signal.reason);
        signal.addEventListener("abort",cancel,{once:true});
        worker.onmessage=({data})=>{
          if(data.progress)onProgress(data.progress);
          else if(data.error)reject(new Error(data.error));
          else resolve(data);
        };
        worker.onerror=event=>reject(new Error(event.message||"3D GRMHD loader failed"));
        worker.postMessage({moduleUrl,metadata});
      });
    }finally{
      signal.removeEventListener("abort",cancel);
      worker.terminate();
    }
  }
  const sigmaMax=Object.freeze({grmhd:1,grmhd3d:50});
  async function readRadioExposure(metadata,signal){
    // A failed calibration must not prevent the verified history from loading.
    // Check the source and the cut together before accepting any gain values.
    try{
      const url=new URL("./data/radio-exposure.json?v=3bff065e1d0e",moduleUrl||document.baseURI);
      const response=await fetch(url,{signal});
      if(!response.ok)return null;
      const table=await response.json();
      const axis=values=>Array.isArray(values)&&values.length>=2&&values.every((x,i)=>Number.isFinite(x)&&(!i||x>values[i-1]));
      if(table.version!==1||table.provenance?.sha256Uncompressed!==metadata.sha256||
         table.provenance.sigmaMaxInclusive!==sigmaMax.grmhd||table.unitsPerEV!==1024||
         !axis(table.tiltDeg)||!axis(table.observationTimeM)||table.observationTimeM.at(-1)!==metadata.times.at(-1))return null;
      const cells=table.tiltDeg.length*table.observationTimeM.length;
      for(const scene of ["m87","sgrA","jet"]){
        const series=table.log2GainQ?.[table.seriesByScene?.[scene]];
        if(!Array.isArray(series)||series.length!==cells||!series.every(q=>Number.isInteger(q)&&q>=-32768&&q<=32767))return null;
      }
      return table;
    }catch{
      return null;
    }
  }
  async function readRadioHistory(metadata,signal){
    // Publish history and calibration together, even on a slow connection.
    const [data,exposure]=await Promise.all([
      readSimulationRecords("grmhd-torus",metadata,signal),readRadioExposure(metadata,signal)
    ]);
    return {...data,exposure};
  }
  function radioGain(table,scene,tilt,time){
    // Both axes are irregular. Clamp in physical coordinates, then interpolate
    // the stored logarithms, including the sign of the viewing angle.
    const interval=(axis,value)=>{
      const x=Math.max(axis[0],Math.min(axis.at(-1),value));
      let i=0;
      while(i<axis.length-2&&axis[i+1]<x)i++;
      return [i,(x-axis[i])/(axis[i+1]-axis[i])];
    };
    const [row,v]=interval(table.tiltDeg,tilt),[column,u]=interval(table.observationTimeM,time);
    const values=table.log2GainQ[table.seriesByScene[scene]],width=table.observationTimeM.length;
    const index=row*width+column;
    const at=i=>values[i]+u*(values[i+1]-values[i]);
    return 2**(((1-v)*at(index)+v*at(index+width))/table.unitsPerEV);
  }
  // A renderer holds one reference from the manifest request through upload.
  // The last release also cancels an unfinished fetch or decode.
  function releaseSimulation(dataset){
    const entry=cachedSimulations.get(dataset);
    if(!entry||--entry.users>0)return;
    cachedSimulations.delete(dataset);
    entry.controller.abort();
  }
  async function loadSimulation(dataset="grmhd-torus",checkCapacity,onProgress){
    if(!["grmhd-torus","grmhd3d"].includes(dataset))throw new Error("Unknown GRMHD dataset");
    let entry=cachedSimulations.get(dataset);
    if(!entry){
      const controller=new AbortController();
      entry={controller,users:0,metadata:readSimulationMetadata(dataset,controller.signal),data:null,listeners:new Set()};
      cachedSimulations.set(dataset,entry);
    }
    if(dataset==="grmhd3d")entry.users++;
    if(onProgress)entry.listeners.add(onProgress);
    const signal=entry.controller.signal;
    try{
      // Capacity belongs to the consumer's GL context, even on a cache hit.
      const metadata=await entry.metadata;
      signal.throwIfAborted();
      checkCapacity?.(metadata);
      entry.data??=dataset==="grmhd3d"?readVolume(metadata,signal,progress=>entry.listeners.forEach(notify=>notify(progress))):readRadioHistory(metadata,signal);
      return await entry.data;
    }catch(error){
      // The small 2D history stays cached on success. Volume users release
      // their own reference on every exit, including capacity failures.
      if(dataset!=="grmhd3d"&&cachedSimulations.get(dataset)===entry)cachedSimulations.delete(dataset);
      throw error;
    }
  }
  const glsl=`
    float plasmaPlanck(float nu,float t){
      // Scale radio frequencies before multiplication and use the small-x
      // expansion; the naive 1e-47 coefficient is not representable in float32.
      float x=4.799243073e-11*nu/t;if(x>80.)return 0.;
      float correction=x<.001?1.-.5*x+x*x/12.:x/(exp(x)-1.);
      return 3.07235837e-19*t*pow(nu*1e-9,2.)*correction;
    }
    float oneMinusExp(float x){return x<.01?x*(1.-.5*x+x*x/6.-x*x*x/24.):1.-exp(-x);}
    mat4 attenuation(float alpha,vec3 absorption,vec3 rho,float ds,out vec4 lteSource){
      alpha*=ds;absorption*=ds;rho*=ds;ds=1.;
      float aq=absorption.x,au=absorption.y,av=absorption.z,rq=rho.x,ru=rho.y,rv=rho.z;
      // Exact gray extinction plus rotation is regular at zero dichroism. The
      // normalized generator keeps large Faraday phases bounded in float32.
      if(all(equal(absorption,vec3(0.)))){
        float phase=length(rho),base=exp(-alpha);lteSource=vec4(oneMinusExp(alpha),0.,0.,0.);
        if(phase==0.)return base*mat4(1.);vec3 axis=rho/phase;
        mat4 J=mat4(vec4(0.),vec4(0.,0.,axis.z,-axis.y),vec4(0.,-axis.z,0.,axis.x),vec4(0.,axis.y,-axis.x,0.));
        // GLSL pow() is undefined for a negative base, even with exponent 2.
        float halfSine=sin(phase*.5);return base*(mat4(1.)+sin(phase)*J+2.*halfSine*halfSine*(J*J));
      }
      // Scale the generator BEFORE squaring/cubing it. Optical depths can
      // combine subnormal dichroism with a finite Faraday phase; working in
      // bounded coefficients avoids both underflowed eigen ratios and J^3
      // overflow without dropping the polarized transfer.
      float scale=max(max(max(abs(aq),abs(au)),abs(av)),max(max(abs(rq),abs(ru)),abs(rv)));
      if(scale==0.){lteSource=vec4(oneMinusExp(alpha),0.,0.,0.);return exp(-alpha)*mat4(1.);}
      absorption/=scale;rho/=scale;aq=absorption.x;au=absorption.y;av=absorption.z;rq=rho.x;ru=rho.y;rv=rho.z;
      mat4 J=mat4(vec4(0.,-aq,-au,-av),vec4(-aq,0.,rv,-ru),vec4(-au,-rv,0.,rq),vec4(-av,ru,-rq,0.));
      mat4 J2=J*J,J3=J2*J;float d=dot(absorption,absorption)-dot(rho,rho),b=dot(absorption,rho),root=length(vec2(d,2.*b));
      float l1sq=d>=0.?(root+d)*.5:2.*b*b/max(1e-30,root-d),l2sq=d<0.?(root-d)*.5:2.*b*b/max(1e-30,root+d);
      float l1=sqrt(max(0.,l1sq)),l2=sqrt(max(0.,l2sq)),den=l1sq+l2sq,base=exp(-alpha),p1=l1*scale,p2=l2*scale;
      if(den<1e-28){
        // Weight each nilpotent polynomial coefficient in log space before
        // multiplying its bounded matrix. An opaque cell can have base=0 and
        // scale^3=Inf separately while its exact attenuator is finite (zero).
        float logScale=log(scale),c1=exp(-alpha+logScale),c2=exp(-alpha+2.*logScale-.69314718056),c3=exp(-alpha+3.*logScale-1.79175946923);
        mat4 result=base*mat4(1.)+c1*J+c2*J2+c3*J3;lteSource=-result[0];
        lteSource.x=oneMinusExp(alpha)-c2*J2[0].x-c3*J3[0].x;return result;
      }
      float ep=exp(-max(0.,alpha-p1)),em=exp(-(alpha+p1)),ch=.5*(ep+em);
      // Bound the unselected series arms too: GPU predication may evaluate
      // both arms, so neither a 0/0 nor a huge phase power is permitted.
      float x1=pow(min(p1,.1),2.),x2=pow(min(p2,.1),2.);
      if(p1<.1)ch=base*(1.+x1*.5+x1*x1/24.+x1*x1*x1/720.);
      float sh=p1<.1?base*scale*(1.+x1/6.+x1*x1/120.+x1*x1*x1/5040.):(ep-em)/(2.*max(1e-30,l1));
      float co=base*cos(p2),si=p2<.1?base*scale*(1.-x2/6.+x2*x2/120.-x2*x2*x2/5040.):base*sin(p2)/max(1e-30,l2);
      float halfSine=sin(p2*.5),difference=(p1<.1?base*(x1*.5+x1*x1/24.+x1*x1*x1/720.):ch-base)+2.*base*halfSine*halfSine;
      float third=max(p1,p2)<.1?base*scale*((x1+x2)/6.+(x1*x1-x2*x2)/120.+(x1*x1*x1+x2*x2*x2)/5040.):sh-si;
      mat4 result=((l2sq*ch+l1sq*co)*mat4(1.)+(l2sq*sh+l1sq*si)*J+difference*J2+third*J3)/den;
      lteSource=-result[0];
      lteSource.x=.5*(oneMinusExp(max(0.,alpha-p1))+oneMinusExp(alpha+p1))-max(0.,dot(absorption,absorption)-l1sq)/den*difference;
      return result;
    }
    vec4 thermalSynch(float ne,float B,float theta,float nu,float cosine,vec3 bess,out vec3 rho){
      float st=sqrt(max(1e-8,1.-cosine*cosine)),nb=2.799249e6*B;
      float x=max(1e-12,nu/(1.5*nb*theta*theta*st)),v=pow(x,1./3.),ex=exp(-1.8899*v),k2=max(1e-30,bess.z);
      float prefactor=ne*2.30707755e-19*nu/(1.73205080757*2.99792458e10*k2);
      vec4 j=prefactor*ex*vec4(2.5651*(1.+1.92/v+.9977/(v*v)),2.5651*(1.+.932/v+.4998/(v*v)),0.,4.*cosine/(3.*st*theta)*(1.8138/x+3.423/(v*v)+.02955/sqrt(x)+2.0377/v));
      float X=sqrt(942.80904158/x);
      float f=2.011*exp(-pow(X,1.035)/4.7)-cos(X*.5)*exp(-sqrt(X)/2.73)-.011*exp(-X/47.2);
      // The weak-field limit has X=0 and zero asymptotic blend. Evaluate the
      // inverse power only in its active range, avoiding an unphysical Inf*0.
      float blend=.5*(1.+tanh(10.*log(max(X,1e-30)/120.)));
      if(blend>0.)f+=(.011*exp(-X/47.2)-pow(2.,-1./3.)/pow(3.,23./6.)*1e4*3.14159265359*pow(X,-8./3.))*blend;
      float base=.00844797245*ne/nu,ratio=nb/nu;
      float rq=base*ratio*ratio*st*st*f*(bess.y/k2+6.*theta);
      float rv=2.*base*ratio*cosine*(bess.x-.4379*log(1.+.001858*pow(X,1.503)))/k2;
      rho=vec3(rq,0.,rv);return j;
    }
  `;
  globalThis.BlackHolePlasma=Object.freeze({besselK,besselTable,velocityTexture,thermalCoefficients,attenuation,multiply,identity,sigmaMax,radioGain,loadSimulation,releaseSimulation,simulationFields,volumeFields,volumeScales,loadTurbulence,readSimulationRecords,glsl});
})();
