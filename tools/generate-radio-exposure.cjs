"use strict";

// Run from the repository root with Node 22 or later:
//   node tools/generate-radio-exposure.cjs [output.json]
// Offline only. Recompute every signed inclination from the verified native
// history. All epochs share a geodesic, but sample different past light cones.
const {readFileSync,writeFileSync}=require("node:fs");
const {join}=require("node:path");
const {gunzipSync}=require("node:zlib");
const {createHash}=require("node:crypto");
const {availableParallelism}=require("node:os");
const {Worker,isMainThread,parentPort,workerData}=require("node:worker_threads");
require("../dist/relativity.js");
require("../dist/astrophysics.js");
require("../dist/plasma.js");
const R=globalThis.BlackHoleRelativity,A=globalThis.BlackHoleAstrophysics,P=globalThis.BlackHolePlasma;
const folder=join(__dirname,"../dist/data"),source="grmhd-torus.f32.gz";
const m=JSON.parse(readFileSync(join(folder,"grmhd-torus.json")));
const [nr,nt]=m.resolution,a=m.spin,end=m.times.at(-1),step=m.times[1]-m.times[0];
const stride=nr*nt*12,rowStride=nt*12;
const models=["m87","sgrA"].map(scene=>A.model({scene})),o=models[0];
const sigmaMaxInclusive=1,frequencyHz=230e9,unitsPerEV=1024;
const targetF={m87:.4301,sgrA:.54,jet:.4301},rings=[[2.5,9],[7,25],[11,11],[23,16]];
const scale=models.map(model=>{
  const unit=model.massRate/(m.accretionRateCode*model.rg**2*A.constants.c)*.001;
  return {ne:unit/1.67262192369e-24,nb:2.799249e6*Math.sqrt(4*Math.PI*unit*8.98755179e20),
    rg:model.rg*100,ratio:model.electronRatio,ref:A.spectralTable("radio",1e11).reference*20};
});
const table=P.besselTable(),tmp=new Float64Array(12);
const thetaTab=Float32Array.from({length:512},(_,i)=>{
  let lo=0,hi=1;
  for(let j=0;j<40;j++){
    const t=(lo+hi)/2;
    if(t+m.thetaSlope/(2*Math.PI)*Math.sin(2*Math.PI*t)>i/511)hi=t;
    else lo=t;
  }
  return (lo+hi)/2;
});
const tiltDeg=[-89,-87.5,-82.5,-73,-22.5,22.5,73,82.5,87.5,89];
for(let angle=-85;angle<=85;angle+=5)tiltDeg.push(angle);
tiltDeg.sort((x,y)=>x-y);
// Resolve the rapid early rise and keep the three measured comparison epochs.
const epochs=new Set([end]);
for(let t=350;t<end;t+=t<410?2.5:5)epochs.add(t);
for(const t of [386,411,601])if(t<=end)epochs.add(t);
const observationTimeM=[...epochs].sort((x,y)=>x-y);
const camera=(scene,tilt)=>A.camera({scene,tilt,zoom:1,observer:"static",flightRadius:80},A.model({scene}));
const scopes={m87:camera("m87",0).framingScale,sgrA:camera("sgrA",0).framingScale};

function history(){
  const bytes=gunzipSync(readFileSync(join(folder,source)));
  if(createHash("sha256").update(bytes).digest("hex")!==m.sha256)throw Error("GRMHD history hash mismatch");
  const values=new Float32Array(bytes.buffer,bytes.byteOffset,bytes.byteLength/4);
  // Interpolate the same orthonormal three-velocity as the WebGL sampler.
  const velocity=P.velocityTexture(values,m);
  for(let i=0,j=0;i<values.length;i+=12,j+=4){
    values[i+4]=velocity[j];values[i+5]=velocity[j+1];values[i+6]=velocity[j+2];
  }
  return values;
}

// A single impact-plane quadrature covers both crops and camera rolls.
// Area weights keep the densely sampled inner rings from biasing p99.
function screenPoints(){
  const points=[],roll=(models[1].roll-models[0].roll)*Math.PI/180,co=Math.cos(roll),si=Math.sin(roll);
  let inner=0,ring=0;
  for(const [outer,count] of rings){
    const dr=(outer-inner)/count;
    for(let j=0;j<count;j++,ring++){
      const r=inner+(j+.5)*dr,n=Math.ceil(2*Math.PI*r/dr);
      for(let i=0;i<n;i++){
        const phi=2*Math.PI*(i/n+.38196601125*ring);
        const x=r*Math.cos(phi),y=r*Math.sin(phi);
        let mask=0;
        if(Math.abs(x)*.056*scopes.m87<1.6&&Math.abs(y)*.056*scopes.m87<1)mask|=1;
        if(Math.abs(co*x+si*y)*.056*scopes.sgrA<1.6&&Math.abs(co*y-si*x)*.056*scopes.sgrA<1)mask|=2;
        if(mask)points.push({x,y,mask,area:dr*2*Math.PI*r/n});
      }
    }
    inner=outer;
  }
  return points;
}
const points=screenPoints();

// Midpoint parallel transport in the observer chart. Reproject the basis
// onto the local screen after every accepted geodesic step.
function screen(g,p,h,v){
  const root=Math.sqrt(1+g.f),u=[...R.scale(g.n,-g.f/root),root],k=R.raise(p,g);
  const norm=x=>R.scale(x,1/Math.sqrt(R.metricDot(x,x,g)));
  const n=norm(R.add(u,k,1/R.dot(u,p)));
  const project=x=>R.add(R.add(x,u,R.metricDot(x,u,g)),n,-R.metricDot(x,n,g));
  h=norm(project(h));v=project(v);return [h,norm(R.add(v,h,-R.metricDot(v,h,g)))];
}

function parallel(g,k,e){
  const lk=R.dot(g.n,k)+k[3],le=R.dot(g.n,e)+e[3],dk=g.dn.map(r=>R.dot(r,k)),de=g.dn.map(r=>R.dot(r,e));
  const c=R.dot(g.df,k)*le+R.dot(g.df,e)*lk+g.f*(R.dot(dk,e)+R.dot(de,k));
  const v=g.n.map((n,i)=>-.5*(n*c+g.f*(dk[i]*le+de[i]*lk)-g.df[i]*lk*le-g.f*(g.dn[0][i]*(k[0]*le+e[0]*lk)+g.dn[1][i]*(k[1]*le+e[1]*lk)+g.dn[2][i]*(k[2]*le+e[2]*lk))));
  return R.raise([...v,-.5*c],g);
}

const mix=(v,w)=>v.map((x,i)=>(x+w[i])/2);

function trace(cam,x0,y0){
  const chart=cam.chart;
  const segments=[];
  let ray=R.initialRay(cam,x0,y0),h=.8;
  let [hor,ver]=screen(cam.g,ray.p,...cam.basis);
  for(let count=0;count<4096;count++){
    const g=R.geometry(ray.x,a,0,chart),k=R.raise(ray.p,g),r=g.r;
    if(r<o.horizon*1.0005||count>0&&r>cam.r&&r>o.outer)return segments;
    const speed=Math.max(1,Math.hypot(...k.slice(0,3)));
    h=Math.min(h,(r<=o.outer*1.02 ? .065 : .16)*r/speed);
    const tr=R.advance(ray,a,0,h,chart),tol=2e-5;
    if(tr.error>tol&&h>1e-5){h*=Math.max(.15,.8*Math.cbrt(tol/tr.error));continue;}
    const x=mix(ray.x,tr.ray.x),p=mix(ray.p,tr.ray.p),mg=R.geometry(x,a,0,chart),mk=R.raise(p,mg);
    // Midpoint parallel transport, then reproject in the Eulerian screen gauge.
    const adv=v=>R.add(v,parallel(mg,mk,R.add(v,parallel(g,k,v),h*.5)),h);
    const nh=adv(hor),nv=adv(ver);
    if(mg.r>o.horizon&&mg.r<o.outer){
      segments.push(segment(mk,x,mg,(ray.time+tr.ray.time)/2,h,mix(hor,nh),mix(ver,nv),cam));
    }
    ray=tr.ray;[hor,ver]=screen(R.geometry(ray.x,a,0,chart),ray.p,nh,nv);
    h*=R.clamp(.9*Math.cbrt(tol/Math.max(tr.error,1e-20)),.5,2);
  }
  throw Error("Geodesic step limit reached");
}

// Convert each accepted midpoint to the native grid and precompute the
// time-independent part of the four-dimensional transport calculation.
function segment(p,x,mg,rayTime,h,hor,ver,cam){
  const chart=cam.chart,r=mg.r;
  const change=v=>chart===1?v:R.changeChart(x,v,a,0,-1,1,cam.r).vector;
  const point=chart===1?x:R.changeChart(x,p,a,0,-1,1,cam.r).position;
  const ip=R.lower(change(p),R.geometry(point,a));
  const t=rayTime+(chart===1?0:2*(R.chartIntegrals(r,a).time-R.chartIntegrals(cam.r,a).time));
  const ct=R.clamp(point[2]/r,-1,1),st=Math.sqrt(1-ct*ct),fi=Math.acos(ct)/Math.PI*511,it=Math.floor(fi);
  const th=thetaTab[it]*(1-(fi-it))+thetaTab[Math.min(it+1,511)]*(fi-it);
  const px=R.clamp(th*nt-.5,0,nt-1),py=R.clamp((Math.log(r)-m.radialStart)/m.radialStep-.5,0,nr-1);
  const ec=R.clamp((r-36)/4,0,1),phi=Math.atan2(point[1],point[0])-Math.atan2(a,r),co=Math.cos(phi),si=Math.sin(phi);
  // Axisymmetry lets us evaluate the fluid at azimuth zero.
  const rot=v=>[v[0]*co+v[1]*si,v[1]*co-v[0]*si,v[2],v[3]];
  const ix=Math.min(nt-2,px|0),iy=Math.min(nr-2,py|0),dx=px-ix,dy=py-iy;
  return {t,r,h:h*(1-ec*ec*(3-2*ec)),ct,st,ip:rot(ip),hor:rot(change(hor)),ver:rot(change(ver)),root:Math.sqrt(1+mg.f),g:mg.f,
    i:(iy*nt+ix)*12,dx,dy,atmos:1.5e-7*r**-1.5};
}

// Stokes propagation requires just the first row of the product of four-by-four matrices.
// Apply the cubic exp(-K ds) of plasma.attenuation by Horner's rule in that row.
function transfer(v,al,aq,au,av,rq,ru,rv,S){
  const d=aq*aq+au*au+av*av-rq*rq-ru*ru-rv*rv,b=aq*rq+au*ru+av*rv,root=Math.sqrt(d*d+4*b*b);
  const l1sq=d>=0?(root+d)/2:2*b*b/Math.max(1e-300,root-d),l2sq=d<0?(root-d)/2:2*b*b/Math.max(1e-300,root+d);
  const l1=Math.sqrt(l1sq),l2=Math.sqrt(l2sq),base=Math.exp(-al);
  let c0=base,c1=base,c2=base*.5,c3=base/6;
  if(root>1e-12){
    const plus=Math.exp(l1-al),minus=Math.exp(-l1-al),ch=(plus+minus)*.5,sh=l1>1e-16?(plus-minus)/2/l1:base,co=base*Math.cos(l2),si=l2>1e-16?base*Math.sin(l2)/l2:base;
    c0=(l2sq*ch+l1sq*co)/root;c1=(l2sq*sh+l1sq*si)/root;c2=(ch-co)/root;c3=(sh-si)/root;
  }
  const w=v[0],x=v[1],y=v[2],z=v[3];
  const j0=-x*aq-y*au-z*av,j1=-w*aq+y*rv-z*ru,j2=-w*au-x*rv+z*rq,j3=-w*av+x*ru-y*rq;
  const a0=c3*j0+c2*w,a1=c3*j1+c2*x,a2=c3*j2+c2*y,a3=c3*j3+c2*z;
  const b0=c1*w-a1*aq-a2*au-a3*av,b1=c1*x-a0*aq+a2*rv-a3*ru,b2=c1*y-a0*au-a1*rv+a3*rq,b3=c1*z-a0*av+a1*ru-a2*rq;
  v[0]=c0*w-b1*aq-b2*au-b3*av;v[1]=c0*x-b0*aq+b2*rv-b3*ru;v[2]=c0*y-b0*au-b1*rv+b3*rq;v[3]=c0*z-b0*av+b1*ru-b2*rq;
  v[4]+=Math.max(0,w-v[0])*S;
}

// Match the shader's thermal emissivity, cold Faraday branch and Bessel lookup.
function layer(v,u,d,theta,norm,mu,en,h,co,si){
  const nu=frequencyHz*en,ds=h*en*u.rg,ne=d*u.ne,nb=u.nb*norm,st2=Math.max(1e-8,1-mu*mu),st=Math.sqrt(st2),ratio=nb/nu,base=.00844797245*ne*ds/nu;
  if(theta<.051||nb<=0){
    if(v[0]===1&&v[1]===0&&v[2]===0&&v[3]===0)return;
    const rq=base*ratio*ratio*st2;
    transfer(v,0,0,0,0,rq*co,rq*si,2*base*ratio*mu,0);return;
  }
  const x=Math.max(1e-12,nu/(1.5*nb*theta*theta*st));
  if((v[0]===1&&v[1]===0&&v[2]===0&&v[3]===0)&&x>125000)return;
  const fi=Math.max(0,Math.min(383,(Math.log10(theta)+1.3)*(383/5.3))),i=(fi|0)*4,f=fi-i/4,i2=Math.min(383*4,i+4);
  const k2=Math.max(1e-30,table[i+2]*(1-f)+table[i2+2]*f);
  const q=Math.cbrt(x),temp=theta*5.92989658e9,y=4.799243073e-11*nu/temp;
  const B=3.07235837e-19*temp*(nu*1e-9)**2*(y<.001?1-.5*y+y*y/12:y/Math.expm1(y));
  const pref=ne*2.30707755e-19*nu*ds/(1.73205080757*2.99792458e10*k2*B)*Math.exp(-1.8899*q);
  const al=pref*2.5651*(1+1.92/q+.9977/(q*q)),S=B/(en*en*en*u.ref);
  const k0=table[i]*(1-f)+table[i2]*f,k1=table[i+1]*(1-f)+table[i2+1]*f;
  const linear=pref*2.5651*(1+.932/q+.4998/(q*q)),circ=pref*4*mu/(3*st*theta)*(1.8138/x+3.423/(q*q)+.02955/Math.sqrt(x)+2.0377/q);
  const cone=Math.min(1,.999*al/Math.max(1e-35,Math.sqrt(linear*linear+circ*circ)));
  const X=Math.sqrt(942.80904158/x),blend=X<16?0:.5*(1+Math.tanh(10*Math.log(X/120)));
  let fm=2.011*Math.exp(-(X**1.035)/4.7)-Math.cos(X*.5)*Math.exp(-Math.sqrt(X)/2.73)-.011*Math.exp(-X/47.2);
  if(blend>0)fm+=(.011*Math.exp(-X/47.2)-2**(-1/3)/3**(23/6)*1e4*Math.PI*X**(-8/3))*blend;
  const rq=base*ratio*ratio*st2*fm*(k1/k2+6*theta),rv=2*base*ratio*mu*(k0-.4379*Math.log(1+.001858*X**1.503))/k2;
  transfer(v,al,linear*cone*co,linear*cone*si,circ*cone,rq*co,rq*si,rv,S);
}

// Interpolate log density and energy before applying the magnetisation cut.
// Both electron models share the projected field and the retarded fluid state.
function integrate(path,times,modes){
  const out=new Float64Array(times.length*2);
  for(let j=0;j<times.length;j++){
    const t=times[j],v=[1,0,0,0,0],w=[1,0,0,0,0];
    let active=modes;
    for(const s of path){
      const em=t+s.t;
      if(em<m.times[0]||em>end)continue;
      let f=Math.min(m.times.length-2,(em-m.times[0])/step|0);
      while(f>0&&em<m.times[f])f--;
      while(f<m.times.length-2&&em>=m.times[f+1])f++;
      const dt=(em-m.times[f])/(m.times[f+1]-m.times[f]),om=1-dt,ix=s.i+f*stride,dx=s.dx,dy=s.dy;
      const w0=(1-dx)*(1-dy),w1=dx*(1-dy),w2=(1-dx)*dy,w3=dx*dy;
      for(let k=0;k<12;k++){
        const i=ix+k,b=i+stride;
        tmp[k]=om*(w0*src[i]+w1*src[i+12]+w2*src[i+rowStride]+w3*src[i+rowStride+12])+dt*(w0*src[b]+w1*src[b+12]+w2*src[b+rowStride]+w3*src[b+rowStride+12]);
      }
      const d=Math.exp(tmp[0]),b=Math.max(1e-30,tmp[2]);
      if(d<s.atmos||b>sigmaMaxInclusive*d)continue;
      const r=s.r,st=s.st,ct=s.ct,g=s.g,root=s.root,p=s.ip;
      const vx=tmp[4],vy=tmp[5],vz=tmp[6],gam=1/Math.sqrt(1-vx*vx-vy*vy-vz*vz),offset=-(1-1/root)*(st*vx+ct*vz)-g/root;
      const ux=(vx+offset*st)*gam,uy=vy*gam,uz=(vz+offset*ct)*gam,ut=gam*root,ku=ux*st+uz*ct+ut;
      const en=p[0]*ux+p[1]*uy+p[2]*uz+p[3]*ut;
      const bx=st*tmp[9]+r*ct*tmp[10]-a*st*tmp[11],by=a*ct*tmp[10]+r*st*tmp[11],bz=ct*tmp[9]-r*st*tmp[10],bt=tmp[8],kb=st*bx+ct*bz+bt;
      const ub=ux*bx+uy*by+uz*bz-ut*bt+g*ku*kb;
      const norm=Math.sqrt(Math.max(0,bx*bx+by*by+bz*bz-bt*bt+g*kb*kb+ub*ub));
      if(norm<=0||en<=0)continue;
      const pbE=(p[0]*bx+p[1]*by+p[2]*bz+p[3]*bt)/en;
      const mu=Math.min(.999999,Math.max(-.999999,-(pbE+ub)/norm));
      const hh=s.hor,vv=s.ver;
      const nx=bx-ux*pbE,ny=by-uy*pbE,nz=bz-uz*pbE,nu=bt-ut*pbE,kn=g*(kb-ku*pbE);
      const hp=nx*hh[0]+ny*hh[1]+nz*hh[2]-nu*hh[3]+kn*(hh[0]*st+hh[2]*ct+hh[3]);
      const vp=nx*vv[0]+ny*vv[1]+nz*vv[2]-nu*vv[3]+kn*(vv[0]*st+vv[2]*ct+vv[3]);
      const den=hp*hp+vp*vp,co=(vp*vp-hp*hp)/den,si=-2*hp*vp/den;
      const internal=Math.exp(tmp[1]),beta2=(2*(m.adiabaticIndex-1)*internal/b)**2;
      const th=(m.adiabaticIndex-1)*internal/d*(1.0888198e13/5.92989658e9)*(1+beta2);
      if(active&1){layer(v,scale[0],d,th/(2+(1+scale[0].ratio)*beta2),norm,mu,en,s.h,co,si);if(v[0]<1e-10)active&=2;}
      if(active&2){layer(w,scale[1],d,th/(2+(1+scale[1].ratio)*beta2),norm,mu,en,s.h,co,si);if(w[0]<1e-10)active&=1;}
      if(!active)break;
    }
    out[2*j]=v[4];out[2*j+1]=w[4];
  }
  return out;
}

function percentile(samples){
  samples.sort((x,y)=>y[0]-x[0]);
  const cutoff=samples[0][0]*1e-4;
  let lit=0;
  for(const [value,area] of samples){
    if(value<=cutoff)break;
    lit+=area;
  }
  let sum=0;
  for(const [value,area] of samples){
    sum+=area;
    if(sum>=lit*.01)return value;
  }
  throw Error("Empty radio screen");
}
function quantize(ev){
  const x=ev*unitsPerEV,lo=Math.floor(x);
  const q=x-lo===.5&&lo%2===0?lo:Math.round(x);
  if(!Number.isFinite(q)||q< -32768||q>32767)throw Error("Invalid log gain");
  return q;
}
function exposureRow(tilt){
  const view=camera("m87",tilt),grids=observationTimeM.map(()=>[[],[]]);
  for(const point of points){
    const path=trace(view,point.x,point.y),values=integrate(path,observationTimeM,point.mask);
    for(let i=0;i<grids.length;i++){
      if(point.mask&1)grids[i][0].push([values[2*i],point.area]);
      if(point.mask&2)grids[i][1].push([values[2*i+1],point.area]);
    }
  }
  return ["m87","sgrA"].map((scene,k)=>grids.map(pair=>quantize(Math.log2(targetF[scene])-Math.log2(percentile(pair[k])))));
}
async function generate(){
  // Independent rows keep the reduction order deterministic across machines.
  const rows=[],count=Math.min(9,availableParallelism());
  await Promise.all(Array.from({length:count},(_,index)=>new Promise((resolve,reject)=>{
    const worker=new Worker(__filename,{workerData:{index,count}});
    worker.on("message",({row,values})=>{
      rows[row]=values;
      process.stderr.write("Completed tilt "+tiltDeg[row]+"°\n");
    });
    worker.on("error",reject);
    worker.on("exit",code=>code?reject(Error("Worker exited with "+code)):resolve());
  })));
  const provenance={
    source,sha256Uncompressed:m.sha256,snapshotCount:m.times.length,nativeTimesM:[m.times[0],end],
    sourceResolution:m.resolution,simulationCommit:m.commit,spin:a,accretionRateCode:m.accretionRateCode,
    sigmaMaxInclusive,sigmaDefinition:"interpolated b_squared / exp(interpolated log_rho)",frequencyHz,
    transfer:"Full Stokes I using first row of matrix product, past light cone, FP64, midpoint screen transport, medium step 0.065r/speed, tolerance 2e-5",
    camera:{observer:"static",radiusM:80,zoom:1,aspect:1.6,rollDegrees:{m87:models[0].roll,sgrA:models[1].roll},framingScale:scopes},
    rays:{domain:"union of both rectangular screen windows in impact coordinates at M87 roll",ringOuterRadiusAndCount:rings,
      angularSamples:"ceil(2*pi*r/dr), phase 0.38196601125 turns per ring",weight:"2*pi*r*dr/nphi",rayCountUnion:points.length},
    percentile:"Raw linear r, no display or filtering. Keep r > 1e-4 * frameMax. Descending cumulative lit area >= 1%; equal weights give sorted ascending floor(0.99*N).",
    grid:{tiltAxis:"tiltDeg",timeAxis:"observationTimeM",tiltCount:tiltDeg.length,timeCount:observationTimeM.length,startM:350,lastM:end},
    // Preserve the original calibration's provenance in the published format.
    targetF,generator:"physics2/adopt.py + sample.cjs"
  };
  const result={version:1,provenance,seriesByScene:{m87:"m87",jet:"m87",sgrA:"sgrA"},
    quantity:"log2(targetF / p99), replaces displayGain for 2D radio intensity only",
    encoding:"int16, nearest even, tilt-major then time, bilinear log2, clamp each axis",
    unitsPerEV,tiltDeg,observationTimeM,log2GainQ:{m87:rows.flatMap(row=>row[0]),sgrA:rows.flatMap(row=>row[1])}};
  writeFileSync(process.argv[2]||join(folder,"radio-exposure.json"),JSON.stringify(result)+"\n");
}
const src=isMainThread?null:history();
if(isMainThread)generate().catch(error=>{console.error(error);process.exitCode=1;});
else for(let row=workerData.index;row<tiltDeg.length;row+=workerData.count){
  parentPort.postMessage({row,values:exposureRow(tiltDeg[row])});
}
