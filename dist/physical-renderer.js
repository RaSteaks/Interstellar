"use strict";

(() => {
  // The renderer is also hosted by verification pages outside dist/.
  const rendererUrl=typeof document!=="undefined"?document.currentScript?.src:null;
  // Programs submitted by precompile() wait here for create() on that context.
  const submitted=new WeakMap();
  function create({canvas,state,onNeedsFrame,onStatus,onDatasetReady,onDataProgress,verification={}},submitOnly=false) {
    const gl=canvas.getContext("webgl2",{alpha:false,antialias:false,powerPreference:"high-performance"});
    if(!gl||!gl.getExtension("EXT_color_buffer_float"))return null;
    const parallel=submitOnly?gl.getExtension("KHR_parallel_shader_compile"):null;
    if(submitOnly&&!parallel)return null;
    const R=globalThis.BlackHoleRelativity,A=globalThis.BlackHoleAstrophysics,P=globalThis.BlackHolePlasma;
    const floatLinear=Boolean(gl.getExtension("OES_texture_float_linear"));
    const gpuTimer=verification.disableTimers?null:gl.getExtension("EXT_disjoint_timer_query_webgl2");
    // Idle drift is quantized to this screen displacement (CSS px) per retrace, so
    // the ambient motion stays continuous at a few retraces per second instead of
    // one retrace per frame. See driftStep in render().
    const DRIFT_RETRACE_PIXELS=12;
    // Discrete sampling levels avoid reallocating float targets for every small
    // timing fluctuation. GPU work, rather than monitor refresh, owns the budget.
    const FRAME_TARGET=36,COST_RATIO=1.35,DIAGNOSTIC_INTERVAL=250,STOKES_BAND=64000;
    // Outside this radius the visible afterglow ring is reconstructed entirely
    // on the output grid. Start sampling its physical edge before the blend.
    const FULL_PORTRAIT_DISTANCE=44;
    const STATIC_JITTER=[[-.25,-.25],[.25,-.25],[-.25,.25],[.25,.25]];
    // Keep CPU packing, texture accounting and the frame budget in lockstep:
    // every cell has 12 values, 32-bit in 2D and 16-bit in 3D. Only the legacy continuation is fixed at 64²;
    // native 3D history obtains all spatial dimensions from its manifest.
    const MAX_FLUID_FRAMES=169,MAX_DYNAMIC_SLOTS=128,HISTORY_WIDTH=64,HISTORY_CELLS=HISTORY_WIDTH*HISTORY_WIDTH,RECORD_COMPONENTS=12,RGBA_COMPONENTS=4;
    const metrics={mode:"webgl2-volume-grrt",frames:0,geodesicBuilds:0,traceWidth:0,traceHeight:0,traceQuality:"interactive",raySamples:0,unfinishedRays:0,invalidRays:0,observerDistance:80,observerKind:"infall",horizonFade:0,stokes:true,timeDependent:true,fluid:"thermal",dataStatus:"idle",dataProgress:null,frameMs:0,sourceParticles:0,historyEndTime:800,latestSimulationTime:800,observationTime:null,solverProgressTime:800,solverStepRate:0,continuationStatus:"idle",cacheSlots:MAX_DYNAMIC_SLOTS,historyMissing:false};
    const vertex=`#version 300 es
      layout(location=0) in vec2 aPosition;out vec2 vUv;
      void main(){vUv=aPosition*.5+.5;gl_Position=vec4(aPosition,0.,1.);}
    `;
    // Shared by the ray kernel and the deferred full-resolution sky pass, so both
    // evaluate one star field and one spectral table.
    const spectrumGlsl=`
      vec3 bandSpectrum(float t){return texture(uSpectrum,vec2((clamp((log(max(t,1e-20))/log(10.)-2.)/8.,0.,1.)*767.+.5)/768.,.5)).rgb;}
    `;
    const skyGlsl=`
      float hash(vec3 p){return fract(sin(dot(p,vec3(127.1,311.7,74.7)))*43758.5453);}
      float valueNoise(vec3 p){
        vec3 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
        return mix(mix(mix(hash(i),hash(i+vec3(1.,0.,0.)),f.x),mix(hash(i+vec3(0.,1.,0.)),hash(i+vec3(1.,1.,0.)),f.x),f.y),
                   mix(mix(hash(i+vec3(0.,0.,1.)),hash(i+vec3(1.,0.,1.)),f.x),mix(hash(i+vec3(0.,1.,1.)),hash(i+vec3(1.,1.,1.)),f.x),f.y),f.z);
      }
      float fbm(vec3 p){float sum=0.,amplitude=.5;for(int i=0;i<4;i++){sum+=amplitude*valueNoise(p);p=p*2.03+17.1;amplitude*=.5;}return sum;}
      // Dust lanes and clouds depend on direction only. The composite pass reads
      // them from a cube map baked once; the ray kernel evaluates them directly.
      vec2 skyNoise(vec3 direction){
        #ifdef SKY_BAKED
        return texture(uSkyNoise,direction).xy;
        #else
        return vec2(fbm(direction*9.+4.2),fbm(direction*5.+1.7));
        #endif
      }
      // Intrinsic angular size belongs to the source sky, before lensing or
      // footprint widening. Both rendering paths use the same background.
      uniform float uStarScale;
      // Star layers: cutoff is the fraction of grid corners left empty, band lifts
      // the density toward the galactic plane. Fluxes follow a power law (many faint
      // stars, few bright ones) and temperatures lean cool, as in a real field.
      // footprint is the angle one output pixel spans on the sky (0 inside the
      // ray kernel). A star narrower than that is widened to it with its total
      // flux kept: the Gaussian integral scales with width^2, so the peak drops
      // by width^2/widened^2. Sub-pixel stars stay visible and stop twinkling as
      // the view turns, and strongly demagnified images near the shadow average
      // into their true mean brightness instead of aliasing.
      vec3 starField(vec3 direction,float grid,float cutoff,float g,float band,float footprint){
        // Star sites sit at half-integer lattice points and are projected onto
        // the sky sphere of radius grid. Only sites within half a cell of that
        // sphere carry a star: a property of the site alone, so a star can
        // never appear for some directions and vanish for their neighbours.
        // The 8 visited are the two sites bracketing the direction on each
        // axis, which includes every site closer than one cell per axis and so
        // every star's full extent. (Earlier, sites around floor() with no
        // shell test skipped near neighbours and cut stars along cell faces,
        // hidden while the sky was blurred at ray resolution.) The layer
        // cutoffs were lowered to keep the former star density in this shell.
        vec3 cell=floor(direction*grid-.5),result=vec3(0.);
        float threshold=cutoff-.09*band;
        for(int i=0;i<8;i++){vec3 c=cell+vec3(float(i&1),float((i>>1)&1),float((i>>2)&1))+.5;
          if(abs(length(c)-grid)>.5)continue;
          float seed=hash(c);if(seed<threshold)continue;
          // A star stays well inside its lattice cube so lensed, stretched images are not clipped at cell borders.
          vec3 point=normalize(c+(vec3(hash(c+2.),hash(c+7.),hash(c+11.))-.5)*.3);
          float width=uStarScale*(.07+.1*hash(c+5.))/grid,delta=length(direction-point),widened=width*width+.36*footprint*footprint;
          float flux=min(.2*pow(1./max(hash(c+9.),.02),.6),2.2);
          float light=exp(-delta*delta/widened)*flux*(width*width/widened);
          float temperature=2800.+9500.*pow(hash(c+13.),1.7);vec3 intrinsic=bandSpectrum(temperature),observed=bandSpectrum(temperature*g);
          result+=observed/max(1e-20,max(max(intrinsic.x,intrinsic.y),intrinsic.z))*light;
        }return result;
      }
      vec3 sky(vec3 direction,float g,float footprint){
        ${verification.skyFrequencyProbe?"return vec3(.125*g);":""}
        vec3 plane=normalize(vec3(.72,.18,.67)),center=normalize(vec3(-.35,.92,.15));
        float latitude=dot(direction,plane),coreward=.5+.5*dot(direction,center);
        // A sky-fixed synthetic Milky Way. Cool diffuse light surrounds
        // a warm central bulge split by foreground dust. Evaluate the fine
        // filaments on the sphere, avoiding seams at a panorama's meridian.
        vec2 cloud=skyNoise(direction);
        float fine=valueNoise(direction*127.+8.7);
        float grain=valueNoise(direction*319.+31.);
        float dust=cloud.x-.5+.22*(fine-.5)+.12*(grain-.5);
        float b=latitude+.095*(cloud.y-.5);
        float band=exp(-102.*b*b),bulge=exp(-13.*(1.-coreward));
        float d=b+.095*dust;
        float lane=exp(-990.*d*d)*(.65+.34*smoothstep(-.18,.16,dust));
        float extinction=(1.-lane)*(1.-.72*band*smoothstep(-.03,.24,dust));
        float clouds=clamp(.45+1.65*(cloud.y-.4)+.38*(fine-.5)+.22*(grain-.5),.04,1.6);
        // Integrate two stellar populations through the same frequency
        // shift as the resolved stars. No light is added to captured rays.
        vec3 blue=bandSpectrum(8600.),gold=bandSpectrum(4550.);
        vec3 arms=bandSpectrum(8600.*g)/max(1e-20,max(blue.r,max(blue.g,blue.b)));
        vec3 core=bandSpectrum(4550.*g)/max(1e-20,max(gold.r,max(gold.g,gold.b)));
        vec3 diffuse=.039*band*arms+.064*bulge*exp(-135.*b*b)*core;
        vec3 stars=starField(direction,45.,.9325,g,band,footprint)+starField(direction,80.,.89,g,band,footprint)+starField(direction,135.,.926,g,band,footprint);
        // More faint sources along the disk and towards the bulge, behind
        // the same dust. Keep the diffuse light and each star's width fixed.
        if(band>.02)stars+=1.6*smoothstep(.02,.3,band)*starField(direction,225.,.975,g,band*(1.2+.65*bulge),footprint);
        vec3 field=extinction*clouds*diffuse+mix(.24,1.,extinction)*stars;
        #ifdef SKY_BAKED
        // In vacuum the source is the sky itself. Emphasise the narrow
        // return image on the escape side, never illuminate captured rays.
        if(uLens.x>0.){
          vec2 p=(vUv-.5)*uCameraExtent*uLens.y;
          p.x=(p.x-uLens.z)/uLens.w;
          float r=max(.001,length(p)),d=r-1.065;
          vec2 arc=p/r;
          float strand=fbm(vec3(arc*3.2,d*18.));
          float light=.36+.52*strand+.23*arc.y-.19*arc.x;
          vec3 tint=mix(vec3(.23,.53,1.),vec3(1.,.57,.32),smoothstep(.2,.93,arc.x*arc.y*1.8+strand*.48));
          float width=max(.008,.75*uLensPixel);
          float focus=.72*exp(-.5*d*d/(width*width))+.11*exp(-abs(d)*16.);
          float veil=.045*exp(-abs(d)*3.1)*strand;
          vec3 lens=tint*(focus*light+veil);
          vec3 bandTint=mix(vec3(.27,.54,1.),vec3(1.,.71,.57),.25*arc.x+.34*arc.y+.4);
          lens+=field*mix(bandTint*1.35,vec3(.85),smoothstep(.15,.95,length(field)));
          field=mix(field,lens*smoothstep(.997,1.042,r),uLens.x);
        }
        #endif
        return field;
      }
    `;
    // The optical PSF is a display cache, independent of physical radiance and
    // exposure. Manual filtering keeps unsupported float-linear devices smooth.
    // The ray kernel reuses it to interpolate the coarse grid during refinement.
    const filter=`
      vec4 filtered(sampler2D tex,vec2 uv){
        #ifdef MANUAL_IMAGE_FILTER
        ivec2 last=textureSize(tex,0)-1;vec2 p=uv*vec2(last+1)-.5,f=fract(p);ivec2 a=ivec2(floor(p));
        return mix(mix(texelFetch(tex,clamp(a,ivec2(0),last),0),texelFetch(tex,clamp(a+ivec2(1,0),ivec2(0),last),0),f.x),mix(texelFetch(tex,clamp(a+ivec2(0,1),ivec2(0),last),0),texelFetch(tex,clamp(a+ivec2(1),ivec2(0),last),0),f.x),f.y);
        #else
        return texture(tex,uv);
        #endif
      }
    `;
    const rayKernel=`#version 300 es
      precision highp float;precision highp int;precision highp sampler2DArray;
      #ifdef VOLUME_POINTS
      uniform ivec2 uResolution;
      // Global first pixel and the half-open range of attempted BS steps.
      uniform ivec3 uSegment;
      layout(location=0) in vec4 oldX;
      layout(location=1) in vec4 oldP;
      layout(location=2) in vec4 oldTotal;
      layout(location=3) in vec4 oldStokes;
      layout(location=4) in vec4 oldStatus;
      layout(location=5) in vec4 oldFlags;
      layout(location=6) in mat4 oldTransfer;
      layout(location=10) in vec4 oldHorizontal;
      layout(location=11) in vec4 oldVertical;
      flat out vec4 nextX,nextP,nextTotal,nextStokes,nextStatus,nextFlags;
      flat out mat4 nextTransfer;
      flat out vec4 nextHorizontal,nextVertical;
      flat out vec4 radiance,stokes,diagnostic,skyMap;
      #else
      in vec2 vUv;layout(location=0) out vec4 radiance;layout(location=1) out vec4 stokes;layout(location=2) out vec4 diagnostic;layout(location=3) out vec4 skyMap;
      #endif
      uniform vec3 uOrigin;uniform vec4 uObserver,uRight,uUp,uForward;
      uniform vec2 uExtent,uConstants,uJitter;uniform float uDistance,uSpin,uCharge,uHorizon,uIsco,uInner,uOuter,uTime,uRg,uDensityUnit,uSpectrumReference,uTolerance,uChart,uRadialSpeed,uElectronRatio,uMediumStep,uDiskCount,uSkyRadius,uEmissionScale,uDiskSplit,uFarStep,uInitialStep;
      uniform bool uResidualDisk;
      uniform highp sampler3D uTurbulence;
      uniform int uFlow,uBand,uPolarization,uMaxSteps,uFrameCount,uHotspot,uSkyEnabled,uDiskStructure,uAzimuthalCount,uPlaneTransport;
      uniform float uRadialCount,uPolarCount,uPolarMinimum,uPolarSpan,uPhiMinimum,uGasGamma,uSigmaMax,uAtmosMinimum,uAtmosCoefficient,uAtmosPower;
      uniform sampler2D uDisk,uSpectrum,uBessel,uTheta;
      uniform sampler2D uCoarseImage,uCoarseDiagnostic,uCoarseSky;uniform int uRefine,uDeferSky;uniform float uEdgeFloor;uniform vec2 uFineTexel;
      uniform float uRimPhase;
      uniform sampler2DArray uFluid,uVelocity,uMagnetic;
      const int MAX_FLUID_FRAMES=169; // 41 historical layers + 128 logical-time slots
      uniform float uTimes[MAX_FLUID_FRAMES];uniform int uLayers[MAX_FLUID_FRAMES];uniform vec2 uGrid;
      ${R.glsl}
      ${P.glsl}
      #ifndef THERMAL_SCALAR
      bool planeTransport;vec4 planeWeights;
      void planeScreen(vec3 x,vec4 p,Geometry m,out vec4 normal,out vec4 tangent){
        normal=vec4(normalize(cross(x,p.xyz)),0.);
        tangent=vec4(cross(normal.xyz,p.xyz),0.);tangent/=sqrt(gdot(tangent,tangent,m));
      }
      #endif
      const float PI=3.141592653589793;
      // Azimuthal/time chart integrals. Every caller anchors the azimuthal term at
      // the observer radius; relativity.js changeChart passes the same anchor, so
      // the JS and GPU chart changes stay exact inverses.
      vec2 chartIntegral(float r){
        float gap=2.*sqrt(1.-uSpin*uSpin-uCharge*uCharge),rp=1.+gap*.5,rm=1.-gap*.5;
        float l=log(abs((r-rp)/(r-rm)));
        return vec2(uSpin/gap*l,log(abs((r-rp)*(r-rm)))+(2.-uCharge*uCharge)/gap*l);
      }
      vec4 convertVector(vec4 v,vec3 x,vec3 target,float r,float from,float to){
        // The chart change is a radius-dependent planar rotation plus a time
        // shift. Its Cartesian Jacobian stays regular on the rotation axis;
        // resolving theta/phi separately would create a spurious 0/0 there.
        Geometry m=metric(x,uSpin,uCharge);float ur=dot(m.dr,v.xyz),D=r*r+uSpin*uSpin,delta=r*r-2.*r+uSpin*uSpin+uCharge*uCharge;
        float angle=(to-from)*(atan(uSpin/r)+chartIntegral(r).x-chartIntegral(uDistance).x),co=cos(angle),si=sin(angle);
        vec2 planar=mat2(co,si,-si,co)*v.xy+(to-from)*uSpin*(1./delta-1./D)*ur*vec2(-target.y,target.x);
        return vec4(planar,v.z,v.w+(to-from)*(2.*r-uCharge*uCharge)/delta*ur);
      }
      bool radialBarrier(vec3 x,vec4 p){
        Geometry m=metric(x,uSpin,uCharge);float ct=x.z/m.r,st=sqrt(max(1e-10,1.-ct*ct));
        float L=x.x*p.y-x.y*p.x,ptheta=dot(p.xyz,vec3(x.xy*ct/st,-m.r*st));
        float Q=ptheta*ptheta+ct*ct*(L*L/(st*st)-uSpin*uSpin*p.w*p.w);
        float A=uSpin*uSpin*p.w*p.w-L*L-Q,D=(L+uSpin*p.w)*(L+uSpin*p.w)+Q;
        if(p.w<=0.||A>=0.)return p.w<=0.;
        float pc=A/(2.*p.w*p.w),qc=D/(2.*p.w*p.w),disc=qc*qc*.25+pc*pc*pc/27.;if(disc>=0.)return false;
        float scale=sqrt(-pc/3.),r=2.*scale*cos(acos(clamp(-qc/(2.*scale*scale*scale),-1.,1.))/3.);
        float potential=p.w*p.w*r*r*r*r+A*r*r+2.*D*r-uCharge*uCharge*D-uSpin*uSpin*Q;
        return r>uHorizon&&m.r<r&&potential<0.;
      }
      // Only visible light stores RGB. The other bands store their physical
      // intensity in red; applying RGB luminance would discard 78.74% of IQUV.
      float bandIntensity(vec3 c){return uBand==0?dot(c,vec3(.2126,.7152,.0722)):c.r;}
      // CPU and GPU share logarithmic radius coordinates, retaining inner-edge detail.
      vec4 disk(float r){
        float radius=clamp(r,uInner,uOuter),index;
        // The residual disc has no plunging branch and may start at ISCO.
        // Use one logarithmic interval, including when inner == ISCO.
        if(uResidualDisk)index=log(radius/uInner)/log(uOuter/uInner)*(uDiskCount-1.);
        else index=radius<=uIsco?log(radius/uInner)/log(uIsco/uInner)*uDiskSplit:uDiskSplit+log(radius/uIsco)/log(uOuter/uIsco)*(uDiskCount-1.-uDiskSplit);
        #ifdef DISK_MANUAL_INTERPOLATION
        int lo=int(floor(index)),hi=min(lo+1,int(uDiskCount)-1);return mix(texelFetch(uDisk,ivec2(lo,0),0),texelFetch(uDisk,ivec2(hi,0),0),fract(index));
        #else
        return texture(uDisk,vec2((index+.5)/uDiskCount,.5));
        #endif
      }
      ${spectrumGlsl}
      float planck(float nu,float t){return plasmaPlanck(nu,t);}
      vec3 bessel(float theta){return texture(uBessel,vec2((clamp((log(theta)/log(10.)+1.3)/5.3,0.,1.)*383.+.5)/384.,.5)).xyz;}
      vec4 fluidLayer(sampler2DArray tex,vec2 uv,float layer){
        #ifdef DISK_MANUAL_INTERPOLATION
        ivec2 last=textureSize(tex,0).xy-1;vec2 pixel=clamp(uv*vec2(last+1)-.5,vec2(0.),vec2(last));ivec2 lo=ivec2(floor(pixel));vec2 f=fract(pixel);
        return mix(mix(texelFetch(tex,ivec3(lo,int(layer)),0),texelFetch(tex,ivec3(min(lo+ivec2(1,0),last),int(layer)),0),f.x),mix(texelFetch(tex,ivec3(min(lo+ivec2(0,1),last),int(layer)),0),texelFetch(tex,ivec3(min(lo+ivec2(1),last),int(layer)),0),f.x),f.y);
        #else
        return texture(tex,vec3(uv,layer));
        #endif
      }
      vec4 fluidSpatial(sampler2DArray tex,vec2 uv,int frame,float phi){
        if(uAzimuthalCount==1)return fluidLayer(tex,uv,float(frame));
        // Each native frame owns all phi slices. Wrap within that frame before
        // temporal interpolation; hardware array filtering never crosses layers.
        float n=float(uAzimuthalCount),index=fract((phi-uPhiMinimum)/(2.*PI))*n-.5,lo=floor(index);
        return mix(fluidLayer(tex,uv,float(frame)*n+mod(lo,n)),fluidLayer(tex,uv,float(frame)*n+mod(lo+1.,n)),fract(index));
      }
      vec4 fluidSample(sampler2DArray tex,vec2 uv,float time,float phi){
        if(uFrameCount<1||time<uTimes[0]||time>uTimes[uFrameCount-1])return vec4(0.);
        int lo=0,hi=uFrameCount-1;
        for(int j=0;j<8;j++){int mid=(lo+hi)/2;if(uTimes[mid]<=time)lo=mid;else hi=mid;}
        int next=min(lo+1,uFrameCount-1);float f=clamp((time-uTimes[lo])/max(.0001,uTimes[next]-uTimes[lo]),0.,1.);
        return mix(fluidSpatial(tex,uv,uLayers[lo],phi),fluidSpatial(tex,uv,uLayers[next],phi),f);
      }
      vec4 cartesian(vec4 spherical,vec3 x,float r,float a){
        float ct=clamp(x.z/r,-1.,1.),st=max(1e-10,length(x.xy)/sqrt(r*r+a*a));
        float delta=r*r-2.*r+a*a+uCharge*uCharge;
        spherical.x+=(rayChart-1.)*(2.*r-uCharge*uCharge)/delta*spherical.y;
        spherical.w+=(rayChart-1.)*a/delta*spherical.y;
        vec3 dr=vec3((r*x.x+rayChart*a*x.y)/(r*r+a*a),(r*x.y-rayChart*a*x.x)/(r*r+a*a),ct);
        vec3 dt=vec3(x.xy*ct/st,-r*st),dp=vec3(-x.y,x.x,0.);
        return vec4(spherical.y*dr+spherical.z*dt+spherical.w*dp,spherical.x);
      }
      vec3 physicalPoint(vec3 x,float r){
        float phi=atan(x.y,x.x)-rayChart*atan(uSpin/r),ct=x.z/r,st=length(x.xy)/sqrt(r*r+uSpin*uSpin);
        if(rayChart<0.)phi+=2.*(chartIntegral(r).x-chartIntegral(uDistance).x);
        return vec3((r*cos(phi)-uSpin*sin(phi))*st,(r*sin(phi)+uSpin*cos(phi))*st,x.z);
      }
      vec4 evolvedVelocity(vec4 packed,vec3 x,float r,out vec4 incoming){
        float physicalPhi=atan(x.y,x.x)-rayChart*atan(uSpin/r);
        if(rayChart<0.)physicalPhi+=2.*(chartIntegral(r).x-chartIntegral(uDistance).x);
        float co=cos(physicalPhi),si=sin(physicalPhi),ct=x.z/r,st=length(x.xy)/sqrt(r*r+uSpin*uSpin);
        vec3 n=vec3(st*co,st*si,ct),ve=vec3(mat2(co,si,-si,co)*packed.xy,packed.z);
        float f=(2.*r-uCharge*uCharge)/(r*r+uSpin*uSpin*ct*ct),root=sqrt(1.+f),gamma=inversesqrt(max(1e-8,1.-dot(ve,ve)));
        vec3 coordinate=ve-(1.-1./root)*n*dot(n,ve);
        incoming=gamma*vec4(coordinate-f*n/root,root);
        if(rayChart>0.)return incoming;
        vec3 physical=vec3((r*co-uSpin*si)*st,(r*si+uSpin*co)*st,x.z);
        return convertVector(incoming,physical,x,r,1.,-1.);
      }
      vec4 thermalVelocity(vec3 x,Geometry m){
        // All thermal velocities are evaluated in the regular ingoing chart.
        // Reuse the caller's radius, sigma and ingoing null direction instead
        // of recomputing the metric for either circular or plunging matter.
        float r=m.r,delta=r*r-2.*r+uSpin*uSpin+uCharge*uCharge,ur,ut,uphi;
        if(r<=uIsco){
          float s2=max(1e-8,1.-x.z*x.z/(r*r)),e=uConstants.x,l=uConstants.y;
          float p=e*(r*r+uSpin*uSpin)-uSpin*l,b=r*r+(l-uSpin*e)*(l-uSpin*e),rr=sqrt(max(0.,p*p-delta*b)),k=b/(p+rr);
          ur=-rr/m.sigma;ut=(uSpin*(l-uSpin*e*s2)+p+(2.*r-uCharge*uCharge)*k)/m.sigma;uphi=(l/s2-uSpin*e+uSpin*k)/m.sigma;
        }else{
          ur=-uRadialSpeed*sqrt(uIsco/r);float kr=sqrt(max(0.,r-uCharge*uCharge)),omega=kr/(r*r+uSpin*kr),s2=1.-x.z*x.z/(r*r);
          float tt=-1.+m.f,tp=-uSpin*m.f*s2,pp=s2*(r*r+uSpin*uSpin+uSpin*uSpin*m.f*s2);
          float utBL=sqrt((1.+m.sigma/delta*ur*ur)/(-(tt+2.*tp*omega+pp*omega*omega)));
          ut=utBL+(2.*r-uCharge*uCharge)/delta*ur;uphi=omega*utBL+uSpin/delta*ur;
        }
        return vec4(ur*m.n+uphi*vec3(-x.y,x.x,0.),ut);
      }
      bool thermalEmitter(vec3 x,Geometry m,out vec4 velocity){
        // Axisymmetry makes the physical-azimuth rotation and its inverse
        // cancel exactly. Construct the ingoing congruence at this same point,
        // then apply only the chart Jacobian's radial twist and time shift.
        float r=m.r,D=r*r+uSpin*uSpin,delta=D-2.*r+uCharge*uCharge;Geometry regular=m;
        regular.n=vec3((r*x.x+uSpin*x.y)/D,(r*x.y-uSpin*x.x)/D,x.z/r);
        velocity=thermalVelocity(x,regular);float norm=gdot(velocity,velocity,regular);if(norm>=0.)return false;
        velocity/=sqrt(-norm);
        if(rayChart<0.){float ur=dot(m.dr,velocity.xyz);velocity.xy+=(rayChart-1.)*uSpin*(1./delta-1./D)*ur*vec2(-x.y,x.x);velocity.w+=(rayChart-1.)*(2.*r-uCharge*uCharge)/delta*ur;}
        return true;
      }
      // One MRI frame occupies eight adjacent height layers. Hardware
      // trilinear filtering wraps only in azimuth. Clamp to layer centres
      // so rays outside the photosphere cannot sample a different time.
      vec2 mriFrame(float frame,float azimuth,float radius,float z){
        float layer=frame*8.+clamp(4.+z,.5,7.5);
        // Across each radial boundary the source box is shear-periodic:
        // q*Lx/Ly times the snapshot phase (35.6 + .4*frame) in turns.
        // Interpolate the two boundary cells with the corresponding shift.
        float shift=.7+.3*frame,tile=floor(radius-.5/48.);
        float x=radius-tile,y=azimuth+shift*tile;
        vec2 value=textureLod(uTurbulence,vec3(y,x,layer/248.),0.).rg;
        float seam=x*48.-47.5;
        if(seam>0.)value=mix(value,textureLod(uTurbulence,vec3(y+shift,0.,layer/248.),0.).rg,seam);
        return 3.*value;
      }
      vec2 mriPair(float centre,float offset,float material,float radius,float z){
        // In local units y/Ly drifts by -q*(x/Ly)*Omega*dt. Undo only
        // this background shear for each native slice, leaving the resolved
        // eddies free to move. Apply the actual orbital speed in its place.
        float sampleTime=centre+offset;
        float first=clamp(floor(sampleTime),0.,29.);
        float shear=-.3*(radius-.5); // q=1.5, Lx/Ly=.5, Omega*dt=.4
        float y=material+shear*(first-centre);
        return mix(mriFrame(first,y,radius,z),mriFrame(first+1.,y+shear,radius,z),sampleTime-first);
      }
      vec2 mriWindow(float window,float offset,float azimuth,float omega,float radius,float z){
        float centre=6.+6.*mod(window,4.);
        float material=(azimuth-omega*offset*16.)/(2.*PI)-.47*window;
        // A local patch does not span the whole optical annulus. Mix two
        // projection scales of the same volume. Integer azimuthal repeats
        // close exactly at 2 pi and both scales follow the local orbit.
        vec2 large=mriPair(centre,offset,material,radius,z);
        vec2 small=mriPair(centre,offset,5.*material+.35*radius,3.25*radius-1.125,z);
        return mix(large,small,.64);
      }
      vec2 mriFactors(float phi,float omega,float r,float z,float time){
        // Project one box across the annulus. Adjacent windows overlap by
        // six outputs; crossfading re-anchors the shear before it winds the
        // cells into rings. The finite box is reused, not extrapolated.
        float radius=clamp(log(r/uInner)/log(uOuter/uInner),0.,1.);
        float phase=time/96.,window=floor(phase),w=fract(phase);
        vec2 a=mriWindow(window,6.*w,phi,omega,radius,z);
        vec2 b=mriWindow(window+1.,6.*(w-1.),phi,omega,radius,z);
        return mix(a,b,smoothstep(0.,1.,w));
      }
      float thermalFluxPattern(float phase,float radial,float seed){
        // Non-resonant integer modes keep the annular average exactly one.
        return (1.+.9*sin(3.*phase+9.*radial+seed))*(1.+.65*sin(7.*phase-19.*radial-1.7*seed))
             *(1.+.4*sin(17.*phase+37.*radial+2.3*seed))*(1.+.2*sin(41.*phase-71.*radial-3.1*seed));
      }
      vec2 thermalFactors(vec3 x,Geometry m,vec4 velocity,float time,float z){
        if(uDiskStructure==0)return vec2(1.);
        float r=m.r,delta=r*r-2.*r+uSpin*uSpin+uCharge*uCharge,ur=dot(m.dr,velocity.xyz);
        float phi=atan(x.y,x.x),angular=(x.x*velocity.y-x.y*velocity.x)/(x.x*x.x+x.y*x.y),clock=velocity.w;
        if(rayChart<0.){
          phi+=2.*atan(uSpin/r)+2.*(chartIntegral(r).x-chartIntegral(uDistance).x);
          angular+=2.*uSpin*(1./delta-1./(r*r+uSpin*uSpin))*ur;
          clock+=2.*(2.*r-uCharge*uCharge)/delta*ur;
        }
        float omega=angular/clock;
        // Convert Cartesian azimuth to the ingoing KS angle. Circular gas in
        // the residual disk has zero radial velocity, so omega is unchanged.
        if(uResidualDisk)return mriFactors(phi-atan(uSpin/r),omega,r,z,time);
        float radial=log(r/uIsco),epoch=floor(time/64.),age=time-epoch*64.;
        // Prescribed surface-flux fluctuations, advected with the SAME fluid
        // angular velocity used for Doppler shifts. This is not a GRMHD solve.
        // Blend finite-lived realizations to avoid indefinitely winding a
        // texture below pixel scale. Epoch replacement has zero weight and
        // zero weight derivative, so emitted light remains continuous.
        // Each realization and their convex blend have unit annular mean;
        // T^4 modulation preserves the base radial bolometric flux.
        float previous=thermalFluxPattern(phi-omega*(age+64.),radial,(epoch-1.)*2.39996323);
        float current=thermalFluxPattern(phi-omega*age,radial,epoch*2.39996323);
        return vec2(mix(previous,current,smoothstep(0.,64.,age)),1.);
      }
      // Sample one physical atmosphere for intensity and polarised transfer.
      // The emission clock and the advected azimuth must use the same chart.
      bool thermalSample(vec3 x,Geometry m,float time,out vec4 velocity,out float ne,out float t){
        float r=m.r;
        vec4 f=disk(r);
        float z=x.z/max(1e-5,f.y);
        if(abs(z)>8.||!thermalEmitter(x,m,velocity))return false;
        if(rayChart<0.&&(uHotspot==1||uDiskStructure!=0))time+=2.*(chartIntegral(r).y-chartIntegral(uDistance).y);
        // R scales the heating flux, G the grey opacity. Both are sampled
        // at this ray segment's emission time and height, not screen UVs.
        vec2 factors=thermalFactors(x,m,velocity,time,z);
        float temperatureRatio=pow(factors.r,.25);
        // Compensate for thermal expansion at fixed orbital frequency.
        // The height-dependent MRI factors can still vary the local column.
        float stretch=uResidualDisk?sqrt(temperatureRatio):1.;
        z/=stretch;
        ne=f.z*factors.g*exp(-.5*z*z)/stretch;
        t=f.x*temperatureRatio;
        if(uHotspot==1){
          float spot=max(uIsco*1.8,7.),omega=1./(pow(spot,1.5)+uSpin),phi=atan(x.y,x.x);
          if(rayChart<0.)phi+=2.*atan(uSpin/r)+2.*(chartIntegral(r).x-chartIntegral(uDistance).x);
          float phase=phi-omega*time,distance=(r-spot)*(r-spot)+4.*r*spot*(sin(phase*.5)*sin(phase*.5));
          t*=pow(1.+8.*exp(-distance/1.5),.25);
        }
        return true;
      }
      #ifndef THERMAL_SCALAR
      void source(vec3 x,vec4 p,float time,vec4 horizontal,vec4 vertical,out vec3 color,out float alpha,out vec3 absorption,out vec3 rho,out vec4 equilibrium,out float emittedEnergy){
        color=vec3(0.);alpha=0.;absorption=vec3(0.);rho=vec3(0.);equilibrium=vec4(1.,0.,0.,0.);emittedEnergy=1.;
        if(uFlow==0)return;Geometry m=metric(x,uSpin,uCharge);float r=m.r;
        if(r<uInner||r>uOuter)return;
        if(planeTransport){
          // In Schwarzschild, the orbital normal is parallel and the second
          // Eulerian-screen axis is parallel modulo a null gauge. Constant
          // observer coefficients therefore preserve the exact polarization
          // class, without integrating two connection ODEs at every step.
          vec4 n,t;planeScreen(x,p,m,n,t);horizontal=planeWeights.x*n+planeWeights.y*t;vertical=planeWeights.z*n+planeWeights.w*t;
        }
        if(rayChart<0.&&uFlow==2)time+=2.*(chartIntegral(r).y-chartIntegral(uDistance).y);
        // Finite simulation history is not wrapped or extrapolated into a
        // different epoch. Geometry and the sky continue beyond missing cells.
        if(uFlow==2&&(time<uTimes[0]||time>uTimes[uFrameCount-1]))return;
        vec4 velocity,magnetic;float ne,t,B=0.,magneticNorm=0.;
        if(uFlow==2){
          vec3 physical=physicalPoint(x,r);float phi=atan(physical.y,physical.x),angle=acos(clamp(x.z/r,-1.,1.));
          float theta=uAzimuthalCount>1?(angle-uPolarMinimum)/uPolarSpan:texture(uTheta,vec2((angle/PI*511.+.5)/512.,.5)).r;
          vec2 uv=vec2(theta,(log(r)-uGrid.x)/uGrid.y/uRadialCount);
          if(theta<0.||theta>1.)return;
          if(uAzimuthalCount==1&&(uv.y<0.||uv.y>1.))return;
          vec4 f=fluidSample(uFluid,uv,time,phi);
          #ifdef VOLUME_POINTS
          // Undo the published encoding after filtering, where it is linear.
          // The rest of log u travels with the velocity, read past the cut.
          float density=exp(f.x+f.w/${P.volumeScales.residual}.),internal,bsq=max(1e-30,f.z/${P.volumeScales.field}.);
          #else
          float density=exp(f.x),internal=exp(f.y),bsq=max(1e-30,f.z);
          #endif
          // Suppress numerical atmosphere and unresolved, highly magnetized
          // funnel cells. The emitting jet sheath remains actual evolved fluid.
          if(density<1.5*max(uAtmosMinimum,uAtmosCoefficient*pow(r,uAtmosPower))||bsq/density>uSigmaMax)return;
          #ifdef VOLUME_POINTS
          vec4 motion=fluidSample(uVelocity,uv,time,phi);
          internal=exp(f.y+motion.w/${P.volumeScales.residual}.);motion.xyz/=${P.volumeScales.velocity}.;
          #endif
          ne=density*uDensityUnit/1.67262192369e-24;
          float beta=2.*(uGasGamma-1.)*internal/bsq,ratio=(1.+uElectronRatio*beta*beta)/(1.+beta*beta);
          t=(uGasGamma-1.)*internal/density*1.0888198e13/(1.+ratio);
          vec4 incoming;
          #ifdef VOLUME_POINTS
          velocity=evolvedVelocity(motion,x,r,incoming);
          float saved=rayChart;rayChart=1.;Geometry regular=metric(physical,uSpin,uCharge);
          vec4 field=cartesian(fluidSample(uMagnetic,uv,time,phi)/${P.volumeScales.field}.,physical,r,uSpin);
          #else
          velocity=evolvedVelocity(fluidSample(uVelocity,uv,time,phi),x,r,incoming);
          float saved=rayChart;rayChart=1.;Geometry regular=metric(physical,uSpin,uCharge);
          vec4 field=cartesian(fluidSample(uMagnetic,uv,time,phi),physical,r,uSpin);
          #endif
          field+=incoming*gdot(field,incoming,regular);magneticNorm=sqrt(max(0.,gdot(field,field,regular)));rayChart=saved;
          magnetic=rayChart>0.?field:convertVector(field,physical,x,r,1.,-1.);
          B=magneticNorm*sqrt(4.*PI*uDensityUnit*8.98755179e20);
        } else {
          if(!thermalSample(x,m,time,velocity,ne,t))return;
          magnetic=vec4(0.);
        }
        emittedEnergy=dot(p,velocity);if(emittedEnergy<=0.)return;float g=1./emittedEnergy;
        // Optical-band integration uses B_nu(g T); g^3 is already included
        // by Planck's scaling identity. No artificial maximum g is imposed.
        if(uFlow==1){
          float hardening=1.+.7*smoothstep(1e5,1e6,t);
          if(r<uIsco)hardening*=pow(uIsco/r,.5);
          color=bandSpectrum(t*g*hardening)/pow(hardening,4.);
          float kappa=ne*6.6524587321e-25;
          // Last-scattering gray atmosphere approximation; transfer through the
          // finite column replaces a particle-weight opacity or incidence floor.
          alpha=kappa;
          if(uPolarization==1){
            vec4 k=raise4(p,m),normal=raise4(vec4(0.,0.,1.,0.),m);normal+=velocity*gdot(normal,velocity,m);normal/=sqrt(max(1e-10,gdot(normal,normal,m)));
            float mu=clamp(abs(gdot(normal,k,m))/emittedEnergy,0.,1.),pol=.11713*(1.-mu)/(1.+3.582*mu);
            vec4 h=horizontal-k*(gdot(horizontal,velocity,m)/emittedEnergy),v=vertical-k*(gdot(vertical,velocity,m)/emittedEnergy);
            float angle=atan(gdot(normal,v,m),gdot(normal,h,m))+.5*PI;
            equilibrium.yz=pol*vec2(cos(2.*angle),sin(2.*angle));
          }
        } else {
          float theta=t/5.92989658e9,nu=(uBand==2?230e9:uBand==1?2.4179892e17:5.45e14)/g;
          if(B<=0.)return;
          vec4 k=raise4(p,m);float bnorm=max(1e-30,magneticNorm),cosine=clamp(-dot(magnetic,p)/(bnorm*emittedEnergy),-.999999,.999999);
          vec4 h=horizontal-k*(gdot(horizontal,velocity,m)/emittedEnergy),v=vertical-k*(gdot(vertical,velocity,m)/emittedEnergy);
          float angle=atan(gdot(magnetic,v,m),gdot(magnetic,h,m))+.5*PI;
          float thetaFit=max(.051,theta);vec3 rotation;vec4 j=thermalSynch(ne,B,thetaFit,nu,cosine,bessel(thetaFit),rotation);
          if(theta<.051){
            // Cold foreground can rotate polarization even when its thermal
            // synchrotron emission at 230 GHz is exponentially negligible.
            float nb=2.799249e6*B;j=vec4(0.);
            rotation=vec3(ne*2.30707755e-19*nb*nb*(1.-cosine*cosine)/(9.1093837e-28*2.99792458e10*nu*nu*nu),0.,2.*ne*2.30707755e-19*nb*cosine/(9.1093837e-28*2.99792458e10*nu*nu));
          }
          float blackbody=planck(nu,t),den=max(1e-35,blackbody);
          alpha=max(0.,j.x/den);vec3 local=j.yzw/den;
          // Enforce the physical Stokes cone only outside the emissivity fit's
          // domain, where independently fitted Q/V could exceed I.
          local*=min(1.,.999*alpha/max(1e-35,length(local)));
          float co=cos(2.*angle),si=sin(2.*angle);
          absorption=vec3(local.x*co-local.y*si,local.x*si+local.y*co,local.z);
          rho=vec3(rotation.x*co,rotation.x*si,rotation.z);
          color=vec3(blackbody*g*g*g/uSpectrumReference);
          if(uBand==0)color*=vec3(.75,.85,1.);
        }
        // Keep the evolved-data edge convention; thermal matter has no
        // artificial outer fade, so its finite boundary must converge in images.
        if(uFlow==2&&uAzimuthalCount==1){float edge=1.-smoothstep(uOuter*.9,uOuter,r);alpha*=edge;absorption*=edge;rho*=edge;}
      }
      #else
      // Gray LTE intensity requires only a scalar optical depth. This variant
      // omits parallel-transported screen vectors and all Stokes matrix work.
      void sourceIntensity(vec3 x,vec4 p,float time,out vec3 color,out float alpha,out float emittedEnergy){
        color=vec3(0.);alpha=0.;emittedEnergy=1.;if(uFlow==0)return;
        Geometry m=metric(x,uSpin,uCharge);float r=m.r;if(r<uInner||r>uOuter)return;
        vec4 velocity;float ne,t;
        if(!thermalSample(x,m,time,velocity,ne,t))return;
        emittedEnergy=dot(p,velocity);if(emittedEnergy<=0.)return;float g=1./emittedEnergy;
        float hardening=1.+.7*smoothstep(1e5,1e6,t);if(r<uIsco)hardening*=pow(uIsco/r,.5);
        color=bandSpectrum(t*g*hardening)/pow(hardening,4.);alpha=ne*6.6524587321e-25;
      }
      #endif
      ${skyGlsl}
      #ifndef THERMAL_SCALAR
      void transportStep(vec3 x,vec3 p,float energy,vec4 a,vec4 b,float h,out vec4 na,out vec4 nb){
        vec4 x1,x2,x3;vec3 p1,p2,p3;rhs(x,p,energy,uSpin,uCharge,x1,p1);
        vec4 a1=parallelDerivative(x,vec4(p,energy),a,uSpin,uCharge),b1=parallelDerivative(x,vec4(p,energy),b,uSpin,uCharge);
        vec3 x2p=x+.5*h*x1.xyz,p2p=p+.5*h*p1;rhs(x2p,p2p,energy,uSpin,uCharge,x2,p2);
        vec4 a2=parallelDerivative(x2p,vec4(p2p,energy),a+.5*h*a1,uSpin,uCharge),b2=parallelDerivative(x2p,vec4(p2p,energy),b+.5*h*b1,uSpin,uCharge);
        vec3 x3p=x+.75*h*x2.xyz,p3p=p+.75*h*p2;
        vec4 a3=parallelDerivative(x3p,vec4(p3p,energy),a+.75*h*a2,uSpin,uCharge),b3=parallelDerivative(x3p,vec4(p3p,energy),b+.75*h*b2,uSpin,uCharge);
        na=a+h*(2./9.*a1+1./3.*a2+4./9.*a3);nb=b+h*(2./9.*b1+1./3.*b2+4./9.*b3);
      }
      void recondition(vec4 p,Geometry m,inout vec4 a,inout vec4 b){
        vec4 u=vec4(-m.f*m.n/sqrt(1.+m.f),sqrt(1.+m.f)),k=raise4(p,m);
        vec4 direction=k/gdot(k,u,m)+u;direction/=sqrt(max(1e-12,gdot(direction,direction,m)));
        a+=u*gdot(a,u,m);a-=direction*gdot(a,direction,m);a/=sqrt(max(1e-12,gdot(a,a,m)));
        b+=u*gdot(b,u,m);b-=direction*gdot(b,direction,m);b-=a*gdot(b,a,m);b/=sqrt(max(1e-12,gdot(b,b,m)));
      }
      #endif
      // Edge refinement: the refinement pass covers the same field of view at a
      // finer grid. Only fine pixels whose coarse neighbourhood changes ray status
      // or luminance contrast trace a ray; the rest reuse the coarse image.
      ${filter}
      // A thin higher-order image can miss the coarse samples completely.
      // Use the actual capture boundary, independent of brightness and
      // camera pose, to select a narrow strip for fresh rays.
      vec2 captureNormal(vec2 uv){
        ivec2 size=textureSize(uCoarseDiagnostic,0),last=size-1;
        ivec2 c=clamp(ivec2(uv*vec2(size)),ivec2(0),last);
        bool captured=texelFetch(uCoarseDiagnostic,c,0).x==2.;
        // The thin secondary image extends farther on the escape side.
        int radius=captured?1:2;
        vec2 normal=vec2(0.);
        for(int j=-1;j<=1;j+=2)for(int i=-1;i<=1;i+=2){
          ivec2 n=clamp(c+radius*ivec2(i,j),ivec2(0),last);
          if((texelFetch(uCoarseDiagnostic,n,0).x==2.)!=captured)normal+=vec2(i,j);
        }
        return dot(normal,normal)>0.?normalize(normal):vec2(0.);
      }
      bool refineEdge(vec2 uv){
        ivec2 last=textureSize(uCoarseDiagnostic,0)-1,c=clamp(ivec2(floor(uv*vec2(last+1))),ivec2(0),last);
        float status=texelFetch(uCoarseDiagnostic,c,0).x,lo=1e30,hi=0.,lum[9];
        // With a deferred sky the coarse image holds no stars. Interpolating the
        // escape direction is only valid where the lens map is smooth, so a
        // neighbour that left in a visibly different direction (about 1.8 degrees)
        // forces a fine ray, as near the critical curve.
        vec4 centerSky=uDeferSky==1?texelFetch(uCoarseSky,c,0):vec4(0.);
        for(int j=-1;j<=1;j++)for(int i=-1;i<=1;i++){
          ivec2 n=clamp(c+ivec2(i,j),ivec2(0),last);
          if(texelFetch(uCoarseDiagnostic,n,0).x!=status)return true;
          if(centerSky.w>0.){vec4 s=texelFetch(uCoarseSky,n,0);if(s.w>0.&&dot(centerSky.xyz,s.xyz)<.9995*length(centerSky.xyz)*length(s.xyz))return true;}
          float l=dot(texelFetch(uCoarseImage,n,0).rgb,vec3(.2126,.7152,.0722));lum[(j+1)*3+i+1]=l;lo=min(lo,l);hi=max(hi,l);
        }
        if(hi-lo<=.25*(hi+lo)+uEdgeFloor)return false;
        // Only coherent edges are refined. A lone bright texel is a sub-pixel star:
        // the coarse grid's four jittered samples already conserve its energy, while
        // one fine sample could miss it.
        float middle=.5*(hi+lo);int bright=0;for(int k=0;k<9;k++)if(lum[k]>middle)bright++;
        return bright>=3&&bright<=6;
      }
      void traceRay(vec2 uv){
        rayChart=uChart;
        vec2 impact=(uv-.5)*uExtent;vec3 direction=normalize(vec3(impact/uDistance,1.));
        vec4 spatial=direction.x*uRight+direction.y*uUp+direction.z*uForward;
        vec4 k=-uObserver+spatial;Geometry initial=metric(uOrigin,uSpin,uCharge);vec4 initialP=lower4(k,initial);
        #ifndef THERMAL_SCALAR
        vec4 horizontal=uRight-direction.x*spatial;horizontal/=sqrt(gdot(horizontal,horizontal,initial));
        vec4 vertical=uUp-direction.y*spatial;vertical-=horizontal*gdot(vertical,horizontal,initial);vertical/=sqrt(gdot(vertical,vertical,initial));
        vec3 angular=cross(uOrigin,initialP.xyz);planeTransport=uPlaneTransport==1&&dot(angular,angular)>1e-16;
        if(planeTransport){vec4 n,t;planeScreen(uOrigin,initialP,initial,n,t);planeWeights=vec4(gdot(horizontal,n,initial),gdot(horizontal,t,initial),gdot(vertical,n,initial),gdot(vertical,t,initial));}
        mat4 transfer=mat4(1.);
        #else
        float transmission=1.;
        #endif
        vec3 x=uOrigin,p=initialP.xyz;float energy=initialP.w,time=0.,h=uInitialStep;
        // The initial far-field trial scales with the empty distance to matter;
        // the usual error/medium limits still accept or reject it.
        // Keep one geometry cache: the final BS stage becomes the next seed.
        // Trial rejection and chart changes reinitialize it at unchanged x/p.
        Geometry m=initial;vec4 rayDx;vec3 rayDp;rhsAtMetric(p,energy,m,rayDx,rayDp);
        vec3 total=vec3(0.);vec4 totalStokes=vec4(0.);
        int status=0,accepted=0;float maxError=0.,depth=0.;bool reachedExterior=uDistance>uHorizon*1.00001;
        bool boundedInterior=uDistance<uHorizon&&radialBarrier(uOrigin,initialP);
        #ifdef VOLUME_POINTS
        // Launch direction, Killing energy and screen weights are constant
        // along a ray. Recreate the FSAL seed at the saved phase-space point
        // in its current chart, including after a rejected trial step.
        if(uSegment.y>0){
          x=oldX.xyz;time=oldX.w;p=oldP.xyz;h=oldP.w;
          total=oldTotal.xyz;totalStokes=oldStokes;
          status=int(oldStatus.x);accepted=int(oldStatus.y);maxError=oldStatus.z;depth=oldStatus.w;
          rayChart=oldFlags.x;reachedExterior=oldFlags.y>0.;
          transfer=oldTransfer;horizontal=oldHorizontal;vertical=oldVertical;
          seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);
        }
        for(int i=uSegment.y;i<uSegment.z&&status==0;i++){
        #else
        for(int i=0;i<4096;i++){
          if(i>=uMaxSteps)break;
        #endif
          if(m.r>uSkyRadius){status=1;break;}
          vec4 velocity=rayDx;
          // The ingoing chart is regular across the future horizon. Backward
          // outgoing branches instead approach the eternal hole's past horizon
          // at infinite coordinate time. Terminate THAT branch, not an interior
          // observer's initially outward past light cone. Negative Killing
          // energy inside cannot connect to a stationary exterior light source.
          if(m.r>uHorizon*1.00001)reachedExterior=true;
          float radial=dot(m.dr,velocity.xyz);
          if((reachedExterior&&m.r<uHorizon*1.0005&&radial<0.)||(boundedInterior&&abs(m.r-uHorizon)<uHorizon*1e-5)||(uDistance<uHorizon&&energy<=0.&&m.r>uHorizon*.99999)||m.r<.08){status=2;break;}
          if(rayChart>0.&&m.r>2.8){
            // An interior ray that reached the well-conditioned exterior can
            // continue in the outgoing chart. Transform tangent and BOTH screen
            // vectors with the Jacobian, including physical time and azimuth.
            vec2 integral=chartIntegral(m.r)-chartIntegral(uDistance);
            float phi=atan(x.y,x.x)-atan(uSpin/m.r)-2.*integral.x,ct=x.z/m.r,st=length(x.xy)/sqrt(m.r*m.r+uSpin*uSpin);
            vec3 target=vec3((m.r*cos(phi)+uSpin*sin(phi))*st,(m.r*sin(phi)-uSpin*cos(phi))*st,x.z);
            vec4 tangent=convertVector(velocity,x,target,m.r,1.,-1.);
            #ifndef THERMAL_SCALAR
            if(!planeTransport){horizontal=convertVector(horizontal,x,target,m.r,1.,-1.);vertical=convertVector(vertical,x,target,m.r,1.,-1.);}
            #endif
            x=target;time-=2.*integral.y;rayChart=-1.;m=metric(x,uSpin,uCharge);p=lower4(tangent,m).xyz;rhsAtMetric(p,energy,m,rayDx,rayDp);
            h=min(h,.05);continue;
          }
          // Geometry error controls the empty far field; there is no fixed
          // 5 r_g ceiling. Constrain entry into the finite medium before applying
          // its vertical/radial scales, so a long vacuum step cannot skip a layer.
          // In the empty thermal far field, the embedded error estimator chooses
          // the accepted step. Retain the tighter geometric cap inside matter.
          // A redshifted ray can travel much less than one cell per unit
          // affine time. Convert the 3D cell and geometry limits with its
          // actual speed, retaining the time bound near a turning point.
          float floorSpeed=uFlow==2&&uAzimuthalCount>1?clamp(abs(velocity.w),1e-5,1.):1.;
          float speed=max(floorSpeed,length(velocity.xyz)),limit=(uFlow==1&&m.r>uOuter?uFarStep:.22)*m.r/speed;
          // A ray returning through the central cavity can re-enter the
          // annulus from below ISCO. Resolve this rim just like the outer one.
          if(uResidualDisk&&m.r<=uInner&&radial>0.)
            limit=min(limit,max(.25*disk(uInner).y*uMediumStep,.8*(uInner-m.r))/speed);
          if(uFlow==1&&m.r>uInner){
            float height=max(1e-5,disk(min(m.r,uOuter)).y);
            if(m.r>uOuter&&radial<0.)limit=min(limit,max(.25*height*uMediumStep,.8*(m.r-uOuter))/speed);
            if(m.r<=uOuter){
              if(x.z*velocity.z<0.||abs(x.z)<8.*height)limit=min(limit,max(.35*height*uMediumStep,.65*(abs(x.z)-5.*height))/max(.02,abs(velocity.z)));
              // A grazing ray can follow the layer for many radial bands.
              // Limit its in-plane advance as well as its vertical step.
              if(abs(x.z)<8.*height){
                float fraction=uResidualDisk?.018:.08;
                limit=min(limit,fraction*uMediumStep*m.r/speed);
              }
            }
          }
          if(uFlow==2&&m.r<uOuter){
            float medium=.065*m.r;
            if(uAzimuthalCount>1){
              float angle=acos(clamp(x.z/m.r,-1.,1.));
              // There is no sampled material in the polar cutouts or below
              // the inner data boundary. Vanishing phi cells on the axis must
              // not force zero affine steps through that unmodeled region.
              if(m.r>=uInner&&angle>=uPolarMinimum&&angle<=uPolarMinimum+uPolarSpan){
                medium=.45*m.r*min(uGrid.y,min(uPolarSpan/uPolarCount,2.*PI*sin(angle)/float(uAzimuthalCount)));
              }else medium=1e30;
            }
            limit=min(limit,medium*uMediumStep/speed);
          }
          h=min(h,limit);vec3 nx,np;float nt,error;
          stepBSSeeded(x,p,time,energy,uSpin,uCharge,h,rayDx,rayDp,nx,np,nt,error,m,rayDx,rayDp);
          // A nonfinite trial is rejected while a smaller affine step remains
          // available. Only a failure at minimum step marks the ray invalid.
          if(any(isnan(nx))||any(isnan(np))||any(isinf(nx))||any(isinf(np))){if(h>1e-5){h=max(1e-5,h*.5);seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);continue;}status=4;break;}
          if(error>uTolerance&&h>1e-5){h*=max(.15,.8*pow(uTolerance/error,1./3.));seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);continue;}
          vec3 midpoint=(x+nx)*.5;vec4 momentum=vec4((p+np)*.5,energy);
          #ifdef THERMAL_SCALAR
          vec3 color;float alpha,emitted;sourceIntensity(midpoint,momentum,uTime+(time+nt)*.5,color,alpha,emitted);
          // The outgoing emitter chart has a pole at the future horizon. If a
          // trial midpoint lands there, retry from the unchanged ray state; a
          // smaller accepted step reaches the existing capture boundary first.
          if(isnan(alpha)||isinf(alpha)||any(isnan(color))||any(isinf(color))||isnan(emitted)||isinf(emitted)){if(h>1e-5){h=max(1e-5,h*.5);seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);continue;}status=4;break;}
          accepted++;maxError=max(maxError,error);
          if(alpha>0.){
            float optical=alpha*h*emitted*uRg,received=transmission*oneMinusExp(optical);
            total+=uEmissionScale*color*received;totalStokes.x+=uEmissionScale*received*bandIntensity(color);
            transmission*=exp(-optical);depth+=optical;if(transmission<2.5e-8){status=3;break;}
          }
          x=nx;p=np;time=nt;
          #else
          vec4 nh=horizontal,nv=vertical;
          if(uPolarization==1&&!planeTransport)transportStep(x,p,energy,horizontal,vertical,h,nh,nv);
          vec3 color,absorption,rho;float alpha,emitted;vec4 equilibrium;
          source(midpoint,momentum,uTime+(time+nt)*.5,(horizontal+nh)*.5,(vertical+nv)*.5,color,alpha,absorption,rho,equilibrium,emitted);
          if(isnan(alpha)||isinf(alpha)||any(isnan(color))||any(isinf(color))||any(isnan(rho))||any(isinf(rho))||any(isnan(absorption))||any(isinf(absorption))||isnan(emitted)||isinf(emitted)){if(h>1e-5){h=max(1e-5,h*.5);seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);continue;}status=4;break;}
          accepted++;maxError=max(maxError,error);
          if(alpha>0.||length(rho)>0.){
            float ds=h*emitted*uRg;vec4 localSource;mat4 local=attenuation(alpha,absorption,rho,ds,localSource);
            if(any(isnan(local[0]))||any(isnan(local[1]))||any(isnan(local[2]))||any(isnan(local[3]))||any(isinf(local[0]))||any(isinf(local[1]))||any(isinf(local[2]))||any(isinf(local[3]))){if(h>1e-5){accepted--;h=max(1e-5,h*.5);seedBS(x,p,energy,uSpin,uCharge,m,rayDx,rayDp);continue;}status=4;break;}
            if(uFlow==1)localSource=equilibrium*oneMinusExp(alpha*ds);
            // Constant-cell LTE source includes internal Faraday rotation.
            vec4 received=transfer*localSource;total+=uEmissionScale*color*max(0.,received.x);totalStokes+=uEmissionScale*received*bandIntensity(color);
            transfer=transfer*local;depth+=alpha*ds;
            if(length(transfer[0])+length(transfer[1])+length(transfer[2])+length(transfer[3])<1e-7){status=3;break;}
          }
          x=nx;p=np;time=nt;horizontal=nh;vertical=nv;
          if(uPolarization==1&&!planeTransport)recondition(vec4(p,energy),m,horizontal,vertical);
          #endif
          h*=clamp(.9*pow(uTolerance/max(error,1e-15),1./3.),.5,2.);
        }
        #ifdef VOLUME_POINTS
        // Preserve completed rays too. The last pass alone resolves sky,
        // residual transmission and categorical diagnostics into the image.
        if(uSegment.z<uMaxSteps){
          nextX=vec4(x,time);nextP=vec4(p,h);nextTotal=vec4(total,0.);nextStokes=totalStokes;
          nextStatus=vec4(float(status),float(accepted),maxError,depth);nextFlags=vec4(rayChart,reachedExterior?1.:0.,0.,0.);
          nextTransfer=transfer;nextHorizontal=horizontal;nextVertical=vertical;
          return;
        }
        #endif
        // Deferred sky: xyz = unit escape direction * g * transmission, w =
        // transmission. The premultiplied form stays meaningful under averaging
        // and bilinear filtering, including next to captured rays (all zero).
        vec4 deferred=vec4(0.);
        if(status==1&&energy>0.){
          Geometry m=metric(x,uSpin,uCharge);vec3 velocity=raise4(vec4(p,energy),m).xyz;
          if(rayChart<0.){float rotation=2.*atan(uSpin/m.r)+2.*(chartIntegral(m.r).x-chartIntegral(uDistance).x),co=cos(rotation),si=sin(rotation),ur=dot(m.dr,velocity);
            vec2 target=mat2(co,si,-si,co)*x.xy;velocity.xy=mat2(co,si,-si,co)*velocity.xy+2.*uSpin*(1./(m.r*m.r-2.*m.r+uSpin*uSpin+uCharge*uCharge)-1./(m.r*m.r+uSpin*uSpin))*ur*vec2(-target.y,target.x);
          }
          // Optical stellar backgrounds do not become radio/X-ray sources just
          // because a false-color palette is selected for those instruments.
          bool lit=uSkyEnabled==1&&(uBand==0||uBand==3);
          #ifdef THERMAL_SCALAR
          float skyWeight=transmission;
          #else
          float skyWeight=max(0.,(transfer*vec4(1.,0.,0.,0.)).x);
          #endif
          if(uDeferSky==1){if(uSkyEnabled==1)deferred=vec4(normalize(velocity)*(skyWeight/energy),skyWeight);lit=false;}
          vec3 background=lit?sky(normalize(velocity),1./energy,0.):vec3(0.);
          #ifdef THERMAL_SCALAR
          total+=background*transmission;totalStokes.x+=transmission*bandIntensity(background);
          #else
          vec4 received=transfer*vec4(1.,0.,0.,0.);total+=background*max(0.,received.x);totalStokes+=received*bandIntensity(background);
          #endif
        }
        if(any(isnan(total))||any(isinf(total))||any(isnan(totalStokes))||any(isinf(totalStokes))){total=vec3(0.);totalStokes=vec4(0.);status=4;}
        if(status==4||any(isnan(deferred))||any(isinf(deferred)))deferred=vec4(0.);
        // status=0 is explicitly unfinished, NEVER advertised as capture.
        #ifdef THERMAL_SCALAR
        float residual=transmission;
        #else
        float residual=max(0.,transfer[0].x);
        #endif
        // Alpha exposes residual intensity transmission for scientific checks.
        radiance=vec4(max(total,vec3(0.)),residual);stokes=totalStokes;diagnostic=vec4(float(status),float(accepted),maxError,status==0?metric(x,uSpin,uCharge).r:depth);skyMap=deferred;
      }
      void main(){
        #ifdef VOLUME_POINTS
        // Batches reuse the same vertex slots. The offset recovers global
        // pixel centres. Jitter changes the launch, never the destination.
        int index=uSegment.x+gl_VertexID;
        ivec2 pixel=ivec2(index%uResolution.x,index/uResolution.x);
        vec2 vUv=(vec2(pixel)+.5)/vec2(uResolution);
        gl_Position=vec4(2.*vUv-1.,0.,1.);gl_PointSize=1.;
        // The 3×3 edge test only depends on the fixed coarse grid. Carry
        // its decision in flags.z instead of repeating the texture reads
        // for every segment. Coarse pixels never consume ray state.
        bool copyCoarse=uRefine==1&&(uSegment.y==0?!refineEdge(vUv):oldFlags.z>0.);
        if(copyCoarse&&uSegment.z<uMaxSteps){nextFlags=vec4(0.,0.,1.,0.);return;}
        #else
        vec2 normal=uRefine!=0&&uResidualDisk?captureNormal(vUv-uJitter):vec2(0.);
        bool rim=dot(normal,normal)>0.;
        if(uRefine==2&&!rim)discard;
        bool copyCoarse=uRefine==1&&!rim&&!refineEdge(vUv);
        #endif
        if(copyCoarse){radiance=filtered(uCoarseImage,vUv);stokes=vec4(0.);diagnostic=vec4(0.);skyMap=uDeferSky==1?filtered(uCoarseSky,vUv):vec4(0.);return;}
        #ifdef VOLUME_POINTS
        traceRay(vUv+uJitter);
        #else
        // On a new view use two points along the normal with pixel variance
        // 1/12. During playback interleave eight strata across frames.
        // Paused refinement uses a four-point rotated grid at one event.
        // Negative alpha tags a refined texel only in the display history.
        vec4 history=vec4(0.);
        if(uRefine==2&&uRimPhase!=0.)history=texelFetch(uCoarseImage,ivec2(gl_FragCoord.xy),0);
        const vec2 offsets[4]=vec2[4](vec2(-.375,-.125),vec2(.125,-.375),vec2(.375,.125),vec2(-.125,.375));
        int count=rim?4:1;
        if(uRefine==2)count=history.a<0. ? 1 : 2;
        vec4 light=vec4(0.),escapeMap=vec4(0.);
        for(int i=0;i<count;i++){
          vec2 offset=offsets[i];
          if(uRefine==2){
            float side=i==0?-1.:1.;
            offset=normal*(history.a<0. ? uRimPhase : .288675*side);
          }
          traceRay(vUv+(rim?offset*uFineTexel:uJitter));
          light+=radiance;escapeMap+=skyMap;
        }
        radiance=light/float(count);skyMap=escapeMap/float(count);
        if(uRefine==2){
          if(history.a<0.)radiance.rgb=mix(radiance.rgb,history.rgb,.67);
          radiance=vec4(min(radiance.rgb,vec3(6.e4)),-1.);
        }
        #endif
      }
    `;
    // The 3D kernel writes a one-pixel point per ray. No interpolation
    // between different physical events or diagnostic codes is permitted.
    const volumeOutput=`#version 300 es
      precision highp float;
      flat in vec4 radiance,stokes,diagnostic,skyMap;
      layout(location=0) out vec4 light;layout(location=1) out vec4 polarization;
      layout(location=2) out vec4 status;layout(location=3) out vec4 escapeMap;
      void main(){light=radiance;polarization=stokes;status=diagnostic;escapeMap=skyMap;}
    `;
    // Bloom pyramid. A bright pass prefilters the image into a base level whose
    // height is fixed relative to the output (540 lines at 1080p, so the halo
    // looks the same at any size or DPR), then halving levels are blurred down
    // and summed back up. Each level's weight sets the halo profile; the wide
    // levels give the long scattering tail that a single kernel cannot reach.
    // Levels are RGBA16F, which WebGL2 always filters linearly.
    const glowPrefilter=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;uniform sampler2D uImage,uStars;uniform vec2 uLevel;uniform int uAddStars;
      ${filter}
      void main(){
        // Bilinear taps two source pixels apart cover the whole base texel, so a
        // one-pixel star is weighted by area and cannot slip between samples.
        ivec2 source=textureSize(uImage,0);if(uAddStars==1)source=max(source,textureSize(uStars,0));
        vec2 span=vec2(source)/uLevel;int n=int(clamp(ceil(max(span.x,span.y)*.5),1.,4.));
        vec3 sum=vec3(0.);
        for(int j=0;j<4;j++)for(int i=0;i<4;i++){if(i>=n||j>=n)continue;
          vec2 uv=vUv+((vec2(i,j)+.5)/float(n)-.5)/uLevel;vec3 light=filtered(uImage,uv).rgb;
          if(uAddStars==1)light=min(light+texture(uStars,uv).rgb,vec3(6e4));
          sum+=light;}
        sum/=float(n*n);
        // Per-channel soft threshold as before; the clamp keeps a single
        // saturated star from flooding the wide levels.
        color=vec4(min(max(sum-.8,0.),vec3(200.)),1.);
      }
    `;
    // 13-tap downsample (a 4x4 box from four overlapping bilinear 2x2 boxes
    // plus a centre box): smooth, and free of the square artefacts of 2x2.
    const glowDown=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;uniform sampler2D uImage;uniform vec2 uTexel;
      vec3 at(vec2 o){return texture(uImage,vUv+o*uTexel).rgb;}
      void main(){
        vec3 centre=at(vec2(-1,-1))+at(vec2(1,-1))+at(vec2(-1,1))+at(vec2(1,1));
        vec3 corners=at(vec2(-2,-2))+at(vec2(2,-2))+at(vec2(-2,2))+at(vec2(2,2));
        vec3 edges=at(vec2(0,-2))+at(vec2(-2,0))+at(vec2(2,0))+at(vec2(0,2));
        color=vec4(centre*.125+corners*.03125+edges*.0625+at(vec2(0))*.125,1.);
      }
    `;
    // Tent upsample of the coarser sum, plus this level weighted.
    const glowUp=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;uniform sampler2D uImage,uCoarser;uniform vec2 uTexel;uniform float uWeight;uniform int uHasCoarser;
      vec3 at(vec2 o){return texture(uCoarser,vUv+o*uTexel).rgb;}
      void main(){
        vec3 sum=texture(uImage,vUv).rgb*uWeight;
        if(uHasCoarser==1)sum+=(at(vec2(0))*4.+(at(vec2(-1,0))+at(vec2(1,0))+at(vec2(0,-1))+at(vec2(0,1)))*2.+at(vec2(-1,-1))+at(vec2(1,-1))+at(vec2(-1,1))+at(vec2(1,1)))/16.;
        color=vec4(sum,1.);
      }
    `;
    const accumulate=`#version 300 es
      precision highp float;in vec2 vUv;layout(location=0) out vec4 radiance;layout(location=1) out vec4 stokes;layout(location=2) out vec4 skyMap;
      uniform sampler2D uImage,uStokes,uSky,uPreviousImage,uPreviousStokes,uPreviousSky;uniform float uWeight;uniform int uHasSky;
      void main(){
        ivec2 pixel=ivec2(gl_FragCoord.xy);
        radiance=texelFetch(uImage,pixel,0);stokes=texelFetch(uStokes,pixel,0);skyMap=vec4(0.);
        if(uWeight<1.){radiance=mix(texelFetch(uPreviousImage,pixel,0),radiance,uWeight);stokes=mix(texelFetch(uPreviousStokes,pixel,0),stokes,uWeight);}
        // Without a deferred sky there is no third attachment; skip its fetches.
        if(uHasSky==1){skyMap=texelFetch(uSky,pixel,0);if(uWeight<1.)skyMap=mix(texelFetch(uPreviousSky,pixel,0),skyMap,uWeight);}
      }
    `;
    // Deferred sky pass. The ray kernel stores where each escaping ray left and
    // how much light survives; the star field is evaluated here once per OUTPUT
    // pixel, so stars stay sharp whatever the ray budget. uOffset removes the
    // sub-pixel camera jitter of the traced samples from the map lookup.
    // The target is half float: radiance above its 65504 range (strongly
    // blueshifted stars) is clamped so Inf can never reach the glow or tone curve.
    const skyComposite=`#version 300 es
      #define SKY_BAKED
      precision highp float;in vec2 vUv;out vec4 color;
      uniform sampler2D uStatus,uForeground;
      uniform bool uOuterContext;
      uniform vec4 uLens;uniform float uLensPixel;
      uniform mat3 uContextBasis;
      uniform sampler2D uSkyMap,uSpectrum;uniform samplerCube uSkyNoise;uniform vec2 uOffset,uTurn,uCameraExtent;uniform vec4 uKillingEnergy;uniform float uFootprint;
      ${filter}
      ${spectrumGlsl}
      ${skyGlsl}
      void main(){
        vec4 map=filtered(uSkyMap,vUv-uOffset);float reach=length(map.xyz);
        // In extended thermal models the camera is inside the outer
        // atmosphere, which can cover the entire sky. Supply a labelled
        // wide-field context only behind dim, optically saturated outskirts.
        // This is display-only: neither the actual escape map nor the
        // radiance, transmission or Stokes buffers are modified.
        if(uOuterContext&&map.w==0.){
          ivec2 dimensions=textureSize(uStatus,0);
          float status=texelFetch(uStatus,min(ivec2(vUv*vec2(dimensions)),dimensions-1),0).r;
          if(status==3.){
            vec3 light=filtered(uForeground,vUv).rgb;
            vec3 axis=uContextBasis*vec3(vUv-.5,1.);
            float outer=smoothstep(.13,.28,length(axis-uContextBasis[2]));
            map.w=outer*(1.-smoothstep(.005,.085,max(light.r,max(light.g,light.b))));
            reach=length(axis);map.xyz=axis;
          }
        }
        // uTurn rotates escape directions about the spin axis by the yaw turned
        // since the trace (cos, sin); see draw().
        vec3 direction=vec3(uTurn.x*map.x-uTurn.y*map.y,uTurn.y*map.x+uTurn.x*map.y,map.z)/max(reach,1e-30);
        // Screen-space derivatives of the lensed direction give the pixel's
        // footprint on the sky, magnification included. They are taken before
        // any branch; a quad straddling the shadow edge sees a meaningless
        // jump, so the footprint is capped well below a star cell.
        float footprint=uFootprint*min(max(length(dFdx(direction)),length(dFdy(direction))),.004);
        // p_t is conserved and linear in the launch tetrad. Recover it at this
        // output pixel: averaging deflected directions shortens their vector
        // near the critical curve, even when their individual frequencies agree.
        vec3 launch=normalize(vec3((vUv-.5)*uCameraExtent,1.));
        float energy=dot(uKillingEnergy,vec4(launch,1.));
        // Filtered coverage may spill over the positive-energy boundary. A
        // nonpositive-energy ray cannot receive the static external sky.
        vec3 stars=vec3(0.);
        if(map.w>1e-7&&reach>0.&&energy>0.)stars=map.w*sky(direction,1./energy,footprint);
        color=vec4(min(stars,vec3(6e4)),1.);
      }
    `;
    // One-off bake of the direction-only Milky Way noise into a cube map face.
    const skyNoiseBake=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;uniform mat3 uFace;
      ${skyGlsl.slice(0,skyGlsl.indexOf("vec2 skyNoise"))}
      void main(){vec2 q=vUv*2.-1.;vec3 direction=normalize(uFace*vec3(q,1.));color=vec4(fbm(direction*9.+4.2),fbm(direction*5.+1.7),0.,1.);}
    `;
    // Share the preset identifiers between the CPU and display shader.
    // The vacuum preset has no disk and is graded in the sky pass.
    const diskStyles={afterglow:0,quasar:1,retrograde:2,extreme:3,charged:4,stellar:5,hotspot:6,plunge:7,m87:8,sgrA:9,jet:10,grmhd3d:11};
    // Work at display resolution: the transport grid is deliberately much
    // coarser, especially while dragging. None of this enters Stokes or HDR
    // readback. Coordinates are in projected shadow radii, with y up.
    const portraitDisplay=`
      uniform float uPortrait,uShadowRadius,uElevation,uAzimuth,uDiskClock;
      uniform int uDiskStyle;
      uniform float uSpin,uCharge,uDiskScale;
      uniform vec2 uRoll,uShadowShape,uShadowOrigin;
      uniform mat3 uDustBasis;
      float grain(vec2 p){
        vec3 q=fract(p.xyx*vec3(.1031,.1030,.0973));
        q+=dot(q,q.yzx+33.33);
        return fract((q.x+q.y)*q.z);
      }
      float wisps(vec2 p){
        vec2 i=floor(p),f=fract(p);f=f*f*(3.-2.*f);
        return mix(mix(grain(i),grain(i+vec2(1,0)),f.x),
                   mix(grain(i+vec2(0,1)),grain(i+1.),f.x),f.y)-.5;
      }
      // Warp elongated bands in orbital coordinates. The circular phase has no
      // seam at the rear of the disk. Drop frequencies the pixel cannot resolve.
      float filaments(float radius,vec2 direction){
        float a=uAzimuth-.24*uDiskClock;
        // Two orbital rates let thin streams slide past slower eddies.
        float drift=uAzimuth-.108*uDiskClock;
        vec2 eddy=mat2(cos(drift),sin(drift),-sin(drift),cos(drift))*direction;
        vec2 v=mat2(cos(a),sin(a),-sin(a),cos(a))*direction;
        float bend=wisps(vec2(radius*5.,eddy.y*3.)+eddy.x);
        float curl=wisps(vec2(radius*14.,v.x*7.)+v.y*3.+bend);
        float t=radius+.023*bend+.008*curl;
        // Both radial spacing and the changing direction on a folded limb
        // limit resolvable detail. A radial derivative alone leaves a comb
        // of sharp moving glints where the projected bands turn back.
        float dx=length(vec2(dFdx(t),dFdy(t)));
        float turn=max(length(dFdx(direction)),length(dFdy(direction)));
        float footprint=max(dx,.16*turn);
        float wide=wisps(vec2(16.*t,v.x*3.)+v.y)*(1.-smoothstep(.025,.08,footprint));
        float narrow=wisps(vec2(60.*t,v.y*9.)+v.x*2.)*(1.-smoothstep(.008,.027,footprint));
        float fine=wisps(vec2(151.*t,v.x*17.)+v.y*5.)*(1.-smoothstep(.003,.011,footprint));
        float glint=smoothstep(.21,.47,narrow+.4*fine);
        return exp(1.13*wide+1.62*narrow+1.78*fine+.57*bend+.4*curl+.31*glint);
      }
      vec3 amber(float flux){
        float e=flux*uExposure;
        // Keep colour separation in the bright approaching arc. Compress
        // its highlights gradually before the final sRGB conversion.
        vec3 copper=mix(vec3(1.,.28,.111),vec3(1.,.665,.34),smoothstep(.035,.58,e));
        float white=1.-exp(-1.1*max(0.,e-.48));
        return aces1(e)*mix(copper,vec3(1.,.963,.859),white);
      }
      // Sample a sphere through a 3D lattice, avoiding a longitude seam
      // and stretching at the poles. Keep the Gaussian within its cell
      // and conserve its integral as the pixel footprint widens.
      vec3 dustStars(vec3 direction){
        vec3 p=direction*218.;
        vec3 cell=floor(p);
        vec2 id=cell.xy+cell.z*vec2(19.,37.);
        float seed=grain(id);
        vec3 delta=fract(p)-.27-.46*vec3(grain(id+3.),grain(id-4.),grain(id+9.));
        vec3 dx=dFdx(p),dy=dFdy(p);
        float width=.038+.036*seed;
        float variance=width*width+.18*(dot(dx,dx)+dot(dy,dy));
        float scatter=exp(-dot(delta,delta)/variance)*width*width/variance;
        return vec3(.78,.85,1.)*scatter*(.012+.19*pow(seed,8.));
      }
      // Display coordinates follow the same camera roll as the ray launch.
      vec2 diskPosition(){
        vec2 offset=gl_FragCoord.xy-.5*uOutput-uShadowOrigin;
        vec2 p=mat2(uRoll.x,-uRoll.y,uRoll.y,uRoll.x)*offset/uShadowRadius;
        p.x=(p.x-uShadowShape.x)/uShadowShape.y;
        return p;
      }
      // The hot disks extend much farther than the residual annulus. At
      // grazing incidence their optically thick foreground covers the core.
      vec3 hotDisk(vec3 bloom,vec3 stars){
        vec2 p=diskPosition();
        float b=max(length(p),.0001),pixel=1./uShadowRadius;
        float tilt=abs(uElevation),side=uElevation<0.?-1.:1.;
        float open=smoothstep(.0,.09,tilt),inclination=1.-tilt*tilt;
        float slope=sqrt(.012+.988*tilt*tilt);
        vec2 plane=vec2(p.x,side*p.y/slope);
        float distance=max(length(plane),.0001);
        vec2 dir=plane/distance;
        // Spin controls both the gap and the compression of the approaching
        // side. Fold the far face over the shadow without a polar seam.
        float fold=.27*(1.+dir.y)*(1.+dir.y)*inclination;
        float r=b*b/(b*b/distance+fold);
        float inner=1.36-.29*uSpin+.29*max(-uSpin,0.)-.14*uCharge*uCharge;
        float t=log(max(r,.1)/inner)+.077*uSpin*dir.x*inclination;
        float width=max(.041,fwidth(t));
        float face=smoothstep(-width,width,t);
        float depth=max(0.,t);
        float rear=max(0.,dir.y)*inclination;
        float top=side*p.y/b;
        float boost=-dir.x*inclination;
        float freq=1.07+.08*uSpin;
        float stream=filaments(t*freq+uCharge*.83,dir);
        vec3 cold=vec3(.085,.22,1.),warm=vec3(.38,.74,1.);
        float gradient=2.2,power=.78,beaming=.87;
        // Optical light is spread across the outer disk. The wider inner
        // cavity of the retrograde disk separates its two emission bands.
        if(uDiskStyle==${diskStyles.retrograde}){
          cold=vec3(.32,.15,.64);warm=vec3(.73,.65,1.);
          gradient=3.8;power=.55;beaming=.68;
          stream*=.19+1.01*smoothstep(.03,.17,abs(depth-.26));
        }else if(uDiskStyle==${diskStyles.extreme}){
          cold=vec3(.18,.21,.86);warm=vec3(.85,.75,.64);
          gradient=3.6;power=.7;beaming=1.4;
        }else if(uDiskStyle==${diskStyles.charged}){
          cold=vec3(.026,.39,.51);warm=vec3(.42,1.,.89);
          gradient=2.9;power=.55;beaming=.62;
          stream*=1.+2.*uCharge*exp(-abs(depth-.38)/.048);
        }else if(uDiskStyle==${diskStyles.stellar}){
          // X-rays come predominantly from the hottest approaching crescent.
          cold=vec3(.043,.12,1.);warm=vec3(.084,.69,1.);
          gradient=4.4;power=.34;beaming=2.28;
        }else if(uDiskStyle==${diskStyles.hotspot}){
          cold=vec3(1.,.137,.041);warm=vec3(1.,.53,.17);
          gradient=3.15;power=.21;beaming=.8;
        }else if(uDiskStyle==${diskStyles.plunge}){
          // The orbital example has a finite outer edge and a moving, patchy
          // source. Let the computed intensity drive the bright clumps.
          cold=vec3(.8,.095,.06);warm=vec3(1.,.67,.37);
          gradient=1.95;power=.54;beaming=.46;
        }
        vec2 uv=.5+(vUv-.5)/uDiskScale;
        float source=filtered(uImage,uv).r;
        float gas=power*(.17+.83*stream)*exp(beaming*boost-(gradient+2.3*rear)*depth);
        if(uDiskStyle==${diskStyles.plunge})gas*=(.25+2.1*sqrt(source/(source+.27)))*(1.-smoothstep(2.5,4.65,r));
        else gas*=.72+.63*sqrt(source/(source+.21));
        float veil=exp(-abs(p.y)*5.7)*(1.-open);
        float disk=open*face*gas;
        if(open<1.){
          // In the edge-on foreground use parallel streaks. Polar stream
          // directions become singular at the centre of the projected sheet.
          float height=p.y+.004*p.x*p.x;
          float threads=filaments(height*1.12,normalize(vec2(p.x,-2.)));
          disk+=veil*(.39+.31*threads)*exp(-.36*abs(p.x));
        }
        float transmission=(1.-veil)*(1.-open*face*(1.-smoothstep(.11,1.45,depth)));
        float gap=b-1.104-.16*max(-uSpin,0.);
        float echo=smoothstep(-.025,.042,gap)*exp(-9.*max(gap,0.)-.69*p.x/b*inclination);
        echo*=filaments(2.1*gap,p/b)*(1.-open*inclination*smoothstep(-.68,.04,top));
        disk+=transmission*echo*mix(.6,.16,open);
        float haze=.035*open*exp(-abs(t)/.22+.67*boost)+.062*luminance(bloom);
        if(uDiskStyle==${diskStyles.hotspot}){
          // Only the ray integral knows the emitting phase and arrival delay.
          // Lift compact excess light above the local orbital background.
          vec2 stepUV=vec2(.27*uShadowRadius/(uOutput.x*uDiskScale),0.);
          float base=.5*(filtered(uImage,uv-stepUV).r+filtered(uImage,uv+stepUV).r);
          float excess=max(0.,source-base);
          disk+=.12*source+1.27*excess/(1.+2.45*base);
        }
        float flux=(disk+haze)*uExposure;
        vec3 tint=mix(cold,warm,smoothstep(.03,.59,flux));
        vec3 color=aces1(flux)*mix(tint,vec3(1.),smoothstep(.49,2.4,flux));
        float d=abs(b-1.),sigma=clamp(.0048,.61*pixel,1.08*pixel);
        float rim=exp(-.5*d*d/(sigma*sigma))+.051*exp(-d/.024)+.014*exp(-d/.072);
        if(uDiskStyle==${diskStyles.extreme}){
          // Resolve successive narrow arcs only where the pixels allow it.
          float separation=.036+.048*(1.+p.x/b)*abs(uSpin);
          float delta=b-1.-separation;
          rim+=.41*exp(-.5*delta*delta/(sigma*sigma))*smoothstep(2.,5.,separation/pixel);
        }
        rim*=transmission*exp((.74*open*top-.9*p.x/b)*inclination-.76);
        color+=mix(warm,vec3(1.),.32)*aces1(rim*uExposure);
        if(uAddStars!=0){
          vec2 q=(vUv-.5)*(1.-.58/(b*b+.4));
          // The orbiting finite disk occults the physical sky at a hard
          // outer radius. Keep its stellar points above the softer outskirts.
          if(uDiskStyle==${diskStyles.plunge})stars*=smoothstep(.15,.7,stars.r);
          vec3 field=tone((uBand==3?stars.rrr:stars)*.29*uSkyExposure)+vec3(.0023,.003,.0044);
          field+=uSkyExposure*dustStars(normalize(uDustBasis*vec3(q,1.)));
          color+=field*smoothstep(1.04,1.9,b)*transmission;
        }
        return color;
      }
      // Keep the recorded structure: pixels without radio emission receive
      // no plasma light. A compressive curve reveals the dim jet sheath
      // without clipping the approaching side or inventing a disk outline.
      vec3 radioFlow(vec3 light,vec3 stars){
        vec2 p=diskPosition();
        float r=max(length(p),.0001);
        // Filter the radio ridge before expanding very dark values. A
        // compact cross removes subpixel pinholes along the shadow.
        vec2 texel=1./vec2(textureSize(uImage,0));
        vec2 x=vec2(texel.x,0.),y=vec2(0.,texel.y);
        float local=filtered(uImage,vUv+x).r+filtered(uImage,vUv-x).r+
                    filtered(uImage,vUv+y).r+filtered(uImage,vUv-y).r;
        float flux=max(0.,(.52*light.r+.12*local)*uExposure);
        vec3 low=vec3(.48,.019,.009),mid=vec3(1.,.26,.033),high=vec3(1.,.89,.56);
        float gain=4.4;
        if(uDiskStyle==${diskStyles.sgrA}){
          low=vec3(.43,.013,.036);mid=vec3(1.,.141,.052);high=vec3(1.,.8,.54);
          gain=3.9;
        }else if(uDiskStyle==${diskStyles.jet}){
          low=vec3(.14,.045,.25);mid=vec3(1.,.197,.045);high=vec3(1.,.914,.8);
          gain=4.4;
        }else if(uDiskStyle==${diskStyles.grmhd3d}){
          // The finite native volume has much lower 230 GHz intensity.
          low=vec3(.29,.021,.056);mid=vec3(1.,.265,.051);high=vec3(1.,.9,.66);
          flux*=29.;gain=2.5;
        }
        float ridge=log(1.+flux*15.);
        float thread=filaments(r+.018*ridge,p/r);
        float eddy=wisps(p*8.+.25*ridge)+.45*wisps(p*25.+.42*ridge);
        float slope=uDiskStyle==${diskStyles.grmhd3d}?.72:.53;
        float value=1.-exp(-gain*pow(flux,slope)*(.86+.14*thread)*exp(.39*eddy));
        vec3 tint=mix(low,mid,smoothstep(.18,.72,value));
        vec3 plasma=mix(tint,high,smoothstep(.66,1.,value))*value*value;
        if(uDiskStyle==${diskStyles.grmhd3d}){
          // A narrow, intensity-weighted highlight ties the sparse samples
          // of the Schwarzschild arc together at native display resolution.
          float d=(r-1.012)/max(.008,.78/uShadowRadius);
          plasma+=vec3(1.,.59,.3)*value*.6*exp(-.5*d*d);
        }
        if(uAddStars==2){
          vec2 q=(vUv-.5)*(1.-.5/(r*r+.42));
          vec3 field=tone(stars*.28*uSkyExposure)+vec3(.0015,.002,.0036);
          field+=dustStars(normalize(uDustBasis*vec3(q,1.)))*uSkyExposure;
          plasma+=field*smoothstep(.96,1.55,r)*(1.-smoothstep(.04,.51,value));
        }
        return plasma;
      }
      vec3 afterglow(vec3 light,vec3 bloom,vec3 stars,vec3 direct){
        vec2 p=diskPosition();
        float b=max(length(p),.0001),pixel=1./uShadowRadius;
        // Keep the front disk thin but finite at zero elevation. As we pass
        // through the plane, its two lensed arcs become symmetric.
        float tilt=abs(uElevation),open=smoothstep(0.,.043,tilt);
        // Narrow the foreground toward the traced projection before
        // returning to direct transport near the outer disk.
        float lift=smoothstep(0.,.07,tilt)*smoothstep(.48,1.,uPortrait);
        float slope=mix(max(.023,.7*tilt),sqrt(.024+.976*tilt*tilt),lift);
        vec2 plane=vec2(p.x,p.y/slope);
        float distance=max(length(plane),.0001);
        vec2 dir=plane/distance;
        float side=uElevation<0.?-1.:1.;
        float farSide=dir.y*side;
        float bend=.269*(1.+farSide)*(1.+farSide)*(1.-tilt*tilt);
        float r=b*b/(b*b/distance+bend);
        float t=log(max(r,.1)/1.19);
        float stream=filaments(t,vec2(dir.x,farSide));
        float width=max(.036,fwidth(t));
        float face=smoothstep(-width,width,t);
        float inner=max(t,0.);
        float boost=exp(-.69*dir.x*(1.-tilt));
        float mri=luminance(light);
        float source=.78+.34*sqrt(mri/(.35+mri));
        // Let cooler diffuse light fill the space between the outer threads.
        float disk=open*face*boost*source*(1.42*stream*exp(-5.1*inner)+(.105*stream+.092)*exp(-1.34*inner));
        float rear=max(0.,farSide)*(1.-tilt);
        disk*=1.+1.86*rear*max(0.,-p.x/b);
        disk*=exp(-2.95*rear*rear*inner)*(1.-smoothstep(5.5,9.,r));
        // The central sheet needs a finite footprint even as the two
        // projected faces pass through each other at grazing incidence.
        float front=1.26*slope*(1.-smoothstep(.65,1.55,abs(p.x)));
        if(open<1.){
          // At grazing incidence orbital coordinates collapse to a line.
          // Resolve a thin core and a softer atmosphere in screen height,
          // using the same moving threads on both sides of zero elevation.
          float h=p.y+side*front*open;
          float thread=filaments(h*1.32,normalize(vec2(p.x,-2.)));
          float waist=1.58*exp(-abs(h)*52.)+.39*exp(-abs(h)*14.);
          disk+=waist*(.62+.38*thread)*(1.-open)*exp(-.54*abs(p.x)-.23*p.x);
        }

        // The returned image sits behind the optically thicker foreground.
        float top=p.y*side/b;
        float back=1.-open*smoothstep(-.68,.04,top);
        float gap=b-1.132;
        float echo=back*smoothstep(-.03,.055,gap)*exp(-8.7*max(gap,0.));
        echo*=mix(1.45,.38,open)*source*filaments(2.3*gap,p/b)*exp(-.57*p.x/b);
        float passage=1.-open*face*(1.-smoothstep(.14,1.86,inner));
        // Evaluate the critical curve analytically at output resolution.
        // A Gaussian pixel footprint keeps the core continuous at phone size.
        float d=abs(b-1.);
        float sigma=clamp(.0048,.61*pixel,1.08*pixel);
        float edge=exp(-.5*d*d/(sigma*sigma));
        float halo=(.068*exp(-d/.019)+.012*exp(-d/.08));
        float rim=.89*edge+halo*clamp(135.*pixel,.35,1.);
        rim*=exp((1.32*top*open-.61*p.x/b)*(1.-tilt)-.72);
        float haze=.036*open*exp(-abs(t)/.245)*boost+.14*luminance(bloom);
        haze+=.014*exp(-abs(b-1.15)/.19);
        vec3 gas=amber(disk+passage*echo+haze);
        vec3 ring=vec3(1.,.77,.45)*aces1(rim*passage*uExposure);
        float sky=smoothstep(1.04,1.9,b)*passage;
        vec3 field=tone(stars*(.21+.25*smoothstep(.1,.8,luminance(stars)))*uSkyExposure);
        if(uAddStars==1){
          vec2 q=(vUv-.5)*(1.-.58/(b*b+.4));
          field+=vec3(.0014,.0019,.0033)+uSkyExposure*dustStars(normalize(uDustBasis*vec3(q,1.)));
        }
        // Cross-fade the two views of the critical curve with one weight.
        // Fading the analytic ridge independently leaves a dark gap before
        // the integrated rays are visible.
        // Leave the foreground on the disk transition even where it
        // crosses the arc, so its opaque band has no circular cutout.
        float nearRim=(1.-smoothstep(.06,.19,d))*(1.-smoothstep(.03,.15,-top)*smoothstep(-.72,-.44,top));
        float blend=mix(smoothstep(0.,.66,uPortrait),smoothstep(0.,.15,uPortrait),nearRim*passage);
        // Align a narrow reconstruction filter with the projected tangent.
        // The transport grid undersamples the thin return image just inside
        // the main ridge. Release the filter before switching to direct rays.
        vec2 normal=vec2(dFdx(b),dFdy(b))/pixel;
        float resolve=(1.-smoothstep(.022,.05,d))*smoothstep(0.,.035,uPortrait);
        if(resolve>0.&&blend<1.){
          vec2 tangent=vec2(-normal.y,normal.x);
          vec2 outer=(1.8*tangent+.55*normal)/uOutput;
          vec2 innerStep=(.75*tangent-.55*normal)/uOutput;
          vec3 avg=.25*(filtered(uImage,vUv+outer).rgb+filtered(uImage,vUv-outer).rgb
                      +filtered(uImage,vUv+innerStep).rgb+filtered(uImage,vUv-innerStep).rgb);
          direct=mix(direct,tone((min(avg+stars,vec3(6e4))+bloom)*uExposure),.84*resolve);
        }
        return mix(direct,gas+ring+field*sky,blend);
      }
    `;
    const display=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;
      uniform sampler2D uImage,uStokes,uDiagnostic,uGlow,uStars;uniform vec2 uOutput;uniform float uExposure,uSkyExposure;uniform int uBand,uDisplay,uDither,uAddStars;
      uniform float uEdgeRadius;
      ${filter}
      float luminance(vec3 value){return dot(value,vec3(.2126,.7152,.0722));}
      vec3 contourLight(vec3 light){
        vec2 stepUV=uEdgeRadius/vec2(textureSize(uImage,0));
        vec2 x=vec2(stepUV.x,0.),y=vec2(0.,stepUV.y);
        float c=luminance(light);
        float l=luminance(filtered(uImage,vUv-x).rgb),r=luminance(filtered(uImage,vUv+x).rgb);
        float b=luminance(filtered(uImage,vUv-y).rgb),t=luminance(filtered(uImage,vUv+y).rgb);
        float high=max(c,max(max(l,r),max(t,b))),low=min(c,min(min(l,r),min(t,b)));
        if(high-low<.15*high+.0005)return light;
        // Local gradient tensor. Opposite slopes on the two sides of a
        // subpixel arc reinforce each other instead of cancelling out.
        vec4 corners=vec4(luminance(filtered(uImage,vUv-x-y).rgb),luminance(filtered(uImage,vUv+x-y).rgb),
                          luminance(filtered(uImage,vUv-x+y).rgb),luminance(filtered(uImage,vUv+x+y).rgb));
        vec4 dx=vec4(b+c,-b-c,t+c,-t-c)+vec4(-l,r,-l,r)+corners*vec4(-1.,1.,-1.,1.);
        vec4 dy=vec4(l+c,r+c,-l-c,-r-c)+vec4(-b,-b,t,t)+corners*vec4(-1.,-1.,1.,1.);
        float xx=dot(dx,dx),yy=dot(dy,dy);
        vec2 axis=vec2(xx-yy,2.*dot(dx,dy));
        float coherence=length(axis)/max(xx+yy,1e-12);
        if(coherence<.2)return light;
        float angle=.5*atan(axis.y,axis.x);
        vec2 tangent=vec2(-sin(angle),cos(angle))*stepUV;
        vec3 along=.28*light+.24*(filtered(uImage,vUv-tangent).rgb+filtered(uImage,vUv+tangent).rgb)
                              +.12*(filtered(uImage,vUv-2.*tangent).rgb+filtered(uImage,vUv+2.*tangent).rgb);
        return mix(light,along,smoothstep(.2,.7,coherence)*smoothstep(.15,.55,(high-low)/high));
      }
      float aces1(float c){c=max(c,0.);return clamp((c*(2.51*c+.03))/(c*(2.43*c+.59)+.14),0.,1.);}
      // Filmic curve on the brightest channel keeps channel ratios (hue), then
      // lets very bright pixels drift toward white instead of clipping flat.
      vec3 tone(vec3 c){
        c=max(c,vec3(0.));float peak=max(c.r,max(c.g,c.b));if(peak<1e-8)return vec3(0.);
        float mapped=aces1(peak);
        return mix(c*(mapped/peak),vec3(mapped),.85*smoothstep(.8,6.,peak));
      }
      ${portraitDisplay}
      vec3 encode(vec3 c){c=clamp(c,0.,1.);return mix(c*12.92,1.055*pow(c,vec3(1./2.4))-.055,step(.0031308,c));}
      float interleavedNoise(vec2 p){return fract(52.9829189*fract(dot(p,vec2(.06711056,.00583715))));}
      // Intensity false colour. Radio keeps the EHT-style afterglow ramp, X-ray
      // uses a cool ramp and total radiation a neutral warm-white ramp.
      vec3 falseColor(float value,int band){
        float t=clamp(value,0.,1.);
        if(band==1)return mix(mix(vec3(0.),vec3(.04,.1,.42),smoothstep(0.,.45,t)),mix(vec3(.16,.62,1.),vec3(.93,.97,1.),smoothstep(.65,1.,t)),smoothstep(.3,.85,t));
        if(band==3)return mix(vec3(0.),vec3(1.,.94,.84),pow(t,.9));
        return mix(mix(vec3(0.),vec3(.72,.045,.004),smoothstep(0.,.48,t)),mix(vec3(1.,.46,.025),vec3(1.,.97,.82),smoothstep(.68,1.,t)),smoothstep(.3,.85,t));
      }
      void main(){
        vec3 light=filtered(uImage,vUv).rgb,bloom=filtered(uGlow,vUv).rgb;
        // A fully graded hot disk samples its own cropped source below.
        // Filtering the uncropped image here would be discarded by the mix.
        bool cropped=uPortrait==1.&&uDiskStyle!=${diskStyles.afterglow}&&uDiskStyle<=${diskStyles.plunge};
        if(uEdgeRadius>0.&&!cropped)light=contourLight(light);
        vec3 stars=uAddStars!=0?texture(uStars,vUv).rgb:vec3(0.);
        // Keep the disk separate for grading, but include the deferred sky in
        // the bolometric intensity just as in the in-loop integration.
        vec3 combined=uAddStars==1?min(light+stars,vec3(6e4)):light;
        vec3 exposed=(combined+bloom)*uExposure;
        vec3 rgb=uBand==0?tone(exposed):falseColor(aces1(exposed.r),uBand);
        if(uDisplay==1){
          vec2 cell=floor(gl_FragCoord.xy/24.),center=(cell+.5)*24.;vec4 s=filtered(uStokes,center/uOutput);
          float degree=length(s.yz)/max(1e-12,s.x),angle=.5*atan(s.z,s.y);
          vec2 d=gl_FragCoord.xy-center,axis=vec2(cos(angle),sin(angle));
          float mark=(1.-smoothstep(.6,1.25,abs(dot(d,vec2(-axis.y,axis.x)))))*(1.-smoothstep(2.+6.*degree,3.+6.*degree,abs(dot(d,axis))));
          mark*=smoothstep(.008,.04,s.x*uExposure)*smoothstep(.01,.05,degree);rgb=mix(rgb,vec3(.92,.97,1.),mark*.85);
        } else if(uDisplay==2){vec4 s=filtered(uStokes,vUv);float v=s.w/max(1e-12,s.x),strength=clamp(abs(v)*20.,0.,1.);rgb=mix(vec3(.12,.15,.18),v>0.?vec3(1.,.46,.12):vec3(.13,.65,.9),strength)*aces1(s.x*uExposure);}
        // Categorical diagnostics must never blend a failed ray into its neighbor.
        else if(uDisplay==3){ivec2 dimensions=textureSize(uDiagnostic,0);vec4 d=texelFetch(uDiagnostic,min(ivec2(vUv*vec2(dimensions)),dimensions-1),0);rgb=d.x==0.?vec3(1.,.1,.8):d.x==4.?vec3(1.,0.,0.):vec3(d.y/600.,d.z*500.,.08);}
        // Radio and X-ray displays carry an explicitly optical backdrop.
        // Composite after the false-colour curve, without the radio gain,
        // so it never enters the source radiance or the Stokes readout.
        if(uAddStars==2){
          float visibility=1.-smoothstep(.01,.36,max(rgb.r,max(rgb.g,rgb.b)));
          rgb+=visibility*tone(stars*uSkyExposure);
        }
        if(uPortrait>0.){
          if(uDiskStyle==${diskStyles.afterglow})rgb=afterglow(light,bloom,stars,rgb);
          else if(uDiskStyle<=${diskStyles.plunge})rgb=mix(rgb,hotDisk(bloom,stars),uPortrait);
          else rgb=mix(rgb,radioFlow(light,stars),uPortrait);
        }
        rgb=encode(rgb);
        // Triangular dither hides 8-bit banding in the dark gradients. It fades out
        // to nothing at true black so the shadow stays exactly black.
        if(uDither==1&&uDisplay!=3){
          float noise=interleavedNoise(gl_FragCoord.xy)+interleavedNoise(gl_FragCoord.xy+vec2(5.3,7.7))-1.;
          rgb+=noise*smoothstep(0.,3./255.,max(rgb.r,max(rgb.g,rgb.b)))/255.;
        }
        color=vec4(rgb,1.);
      }
    `;
    // Reconstruct radiance on a finer grid without changing the raw ray
    // buffers. Each ray landed at pixel centre + jitter, so gather around
    // the inverse-shifted coordinate, not the same integer index each frame.
    const resolve=`#version 300 es
      precision highp float;in vec2 vUv;out vec4 color;
      uniform highp sampler2D uCurrent,uHistory;
      uniform vec2 uOffset;uniform bool uHasHistory;
      void main(){
        ivec2 size=textureSize(uCurrent,0),last=size-1;
        vec2 p=vUv*vec2(size)-.5-uOffset;
        ivec2 origin=ivec2(floor(p));vec2 f=fract(p);
        vec3 sum=vec3(0.),lo=vec3(1.e30),hi=vec3(0.);
        float weight=0.;
        for(int j=0;j<2;j++)for(int i=0;i<2;i++){
          ivec2 offset=ivec2(i,j);
          vec3 value=texelFetch(uCurrent,clamp(origin+offset,ivec2(0),last),0).rgb;
          vec2 delta=f-vec2(offset);
          float w=exp(-6.*dot(delta,delta));
          if(!uHasHistory)w=(1.-abs(delta.x))*(1.-abs(delta.y));
          sum+=w*value;weight+=w;
          lo=min(lo,value);hi=max(hi,value);
        }
        // Nonnegative alpha is accumulated sample weight. Never reuse a
        // tagged rim sample as history for the lower-resolution disk.
        // Reject stale features when the neighbourhood no longer contains
        // them, and age old rays as the emitting gas moves.
        if(uHasHistory){
          vec4 history=texelFetch(uHistory,ivec2(gl_FragCoord.xy),0);
          float w=.76*max(0.,history.a);
          sum+=w*clamp(history.rgb,lo,hi);weight+=w;
        }
        color=vec4(min(sum/weight,vec3(6.e4)),weight);
      }
    `;
    const resources=[];
    // Submit all links sharing a vertex shader before the first blocking
    // status query, so the driver can overlap compilation of the passes.
    function compile(type,source){
      const shader=gl.createShader(type);
      gl.shaderSource(shader,source);gl.compileShader(shader);
      return shader;
    }
    function submitPrograms(vertexSource,fragments,varyings){
      const vs=compile(gl.VERTEX_SHADER,vertexSource);
      const pending=Object.entries(fragments).map(([name,source])=>{
        const p=gl.createProgram(),fs=compile(gl.FRAGMENT_SHADER,source);
        gl.attachShader(p,vs);gl.attachShader(p,fs);
        if(varyings)gl.transformFeedbackVaryings(p,varyings,gl.INTERLEAVED_ATTRIBS);
        gl.linkProgram(p);
        return {name,p,fs};
      });
      return {vs,pending};
    }
    function linkPrograms({vs,pending}){
      const result={};
      try{
        for(const {name,p,fs} of pending){
          if(!gl.getProgramParameter(p,gl.LINK_STATUS)){
            const error=[gl.getProgramInfoLog(p),gl.getShaderInfoLog(vs),gl.getShaderInfoLog(fs)].filter(Boolean).join("\n");
            throw new Error(error||"Physical renderer shader link failed: "+name);
          }
          const u={},count=gl.getProgramParameter(p,gl.ACTIVE_UNIFORMS);
          for(let i=0;i<count;i++){
            const uniform=gl.getActiveUniform(p,i).name;
            u[uniform.replace(/\[0\]$/,"")]=gl.getUniformLocation(p,uniform);
          }
          result[name]={p,u};
        }
      }catch(error){
        for(const item of pending)gl.deleteProgram(item.p);
        throw error;
      }finally{
        gl.deleteShader(vs);
        for(const item of pending)gl.deleteShader(item.fs);
      }
      for(const {p} of pending)resources.push(()=>gl.deleteProgram(p));
      return result;
    }
    // Compile the gray intensity kernel separately so unused polarization work
    // cannot remain in a runtime branch. GRMHD always uses the full program.
    // A test-only unseeded variant recomputes the same first derivative each
    // step, allowing scientific comparisons without adding a runtime GPU branch.
    const integratedKernel=verification.forceUnseededBS?rayKernel.replace("stepBSSeeded(x,p,time,energy,uSpin,uCharge,h,rayDx,rayDp,nx,np,nt,error,m,rayDx,rayDp);","stepBS(x,p,time,energy,uSpin,uCharge,h,nx,np,nt,error);seedBS(nx,np,energy,uSpin,uCharge,m,rayDx,rayDp);"):rayKernel;
    const filteredFragment=source=>floatLinear?source:source.replace("#version 300 es","#version 300 es\n#define MANUAL_IMAGE_FILTER");
    const sampledKernel=floatLinear?integratedKernel:integratedKernel.replace("#version 300 es","#version 300 es\n#define DISK_MANUAL_INTERPOLATION\n#define MANUAL_IMAGE_FILTER");
    const imagePrograms=submitted.get(gl)||submitPrograms(vertex,{
      traceProgram:sampledKernel,
      scalarProgram:sampledKernel.replace("#version 300 es","#version 300 es\n#define THERMAL_SCALAR"),
      displayProgram:filteredFragment(display),
      glowPrefilterProgram:filteredFragment(glowPrefilter),glowDownProgram:glowDown,glowUpProgram:glowUp,
      skyProgram:filteredFragment(skyComposite),skyBakeProgram:skyNoiseBake,
      accumulateProgram:accumulate,resolveProgram:resolve
    });
    if(submitOnly){
      submitted.set(gl,imagePrograms);
      return ()=>imagePrograms.pending.every(({p})=>gl.getProgramParameter(p,parallel.COMPLETION_STATUS_KHR));
    }
    submitted.delete(gl);
    const {traceProgram,scalarProgram,displayProgram,glowPrefilterProgram,glowDownProgram,glowUpProgram,skyProgram,skyBakeProgram,accumulateProgram,resolveProgram}=linkPrograms(imagePrograms);
    let volumeProgram=null,rayBuffers=null;
    // Two 3 MiB buffers bound both memory and the longest individual draw.
    // Each transform-feedback record is 12 vec4s in vertex location order,
    // with the transfer matrix occupying four consecutive locations.
    const VOLUME_BATCH=16384,VOLUME_STEPS=verification.forceSingleVolumePass?4096:128;
    const rayVaryings=["nextX","nextP","nextTotal","nextStokes","nextStatus","nextFlags","nextTransfer","nextHorizontal","nextVertical"];
    function createRayBuffer(){
      const buffer=gl.createBuffer(),vao=gl.createVertexArray();
      resources.push(()=>{gl.deleteVertexArray(vao);gl.deleteBuffer(buffer);});
      if(!buffer||!vao)throw new Error(`Cannot allocate volume ray storage (WebGL ${gl.getError()})`);
      const slots=12,vectorBytes=4*Float32Array.BYTES_PER_ELEMENT,stride=slots*vectorBytes;
      gl.bindVertexArray(vao);gl.bindBuffer(gl.ARRAY_BUFFER,buffer);
      try{
        gl.bufferData(gl.ARRAY_BUFFER,stride*VOLUME_BATCH,gl.DYNAMIC_COPY);
        for(let i=0;i<slots;i++){
          gl.enableVertexAttribArray(i);gl.vertexAttribPointer(i,4,gl.FLOAT,false,stride,i*vectorBytes);
        }
        const error=gl.getError();
        if(error!==gl.NO_ERROR)throw new Error(`Cannot initialize volume ray storage (WebGL ${error})`);
      }finally{
        gl.bindVertexArray(null);gl.bindBuffer(gl.ARRAY_BUFFER,null);
      }
      return {buffer,vao};
    }
    function prepareVolumeProgram(){
      // The program and its two buffers are created synchronously as a unit.
      // Roll back only this attempt so a reset cannot reuse an empty buffer
      // and the full-screen passes remain available to other presets.
      const start=resources.length;
      try{
        const buffers=[createRayBuffer(),createRayBuffer()];
        const pointKernel=sampledKernel.replace("#version 300 es","#version 300 es\n#define VOLUME_POINTS");
        const program=linkPrograms(submitPrograms(pointKernel,{volume:volumeOutput},rayVaryings)).volume;
        rayBuffers=buffers;
        volumeProgram=program;
      }catch(error){
        resources.splice(start).reverse().forEach(cleanup=>cleanup());
        throw error;
      }
    }
    const quad=gl.createBuffer();gl.bindBuffer(gl.ARRAY_BUFFER,quad);gl.bufferData(gl.ARRAY_BUFFER,new Float32Array([-1,-1,1,-1,-1,1,-1,1,1,-1,1,1]),gl.STATIC_DRAW);resources.push(()=>gl.deleteBuffer(quad));
    gl.enableVertexAttribArray(0);gl.vertexAttribPointer(0,2,gl.FLOAT,false,0,0);
    const textures=new Set();
    function texture(width,height,data=null,depth=0,format=gl.RGBA32F){
      const t=gl.createTexture(),target=depth?gl.TEXTURE_2D_ARRAY:gl.TEXTURE_2D,linear=floatLinear||format===gl.RGBA16F?gl.LINEAR:gl.NEAREST;
      gl.bindTexture(target,t);gl.texParameteri(target,gl.TEXTURE_MIN_FILTER,linear);gl.texParameteri(target,gl.TEXTURE_MAG_FILTER,linear);
      gl.texParameteri(target,gl.TEXTURE_WRAP_S,gl.CLAMP_TO_EDGE);gl.texParameteri(target,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
      if(!depth)gl.texImage2D(target,0,format,width,height,0,gl.RGBA,gl.FLOAT,data);
      else if(data)gl.texImage3D(target,0,format,width,height,depth,0,gl.RGBA,gl.FLOAT,data);
      else gl.texStorage3D(target,1,format,width,height,depth);
      textures.add(t);metrics.registeredTextures=textures.size;return t;
    }
    // A complete 1-texel volume keeps the shared shader valid on all
    // scenes, including before the first verified turbulence data arrives.
    const turbulenceTexture=gl.createTexture();
    gl.bindTexture(gl.TEXTURE_3D,turbulenceTexture);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MIN_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_S,gl.REPEAT);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_T,gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_3D,gl.TEXTURE_WRAP_R,gl.CLAMP_TO_EDGE);
    gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,1,1,1,0,gl.RG,gl.UNSIGNED_BYTE,new Uint8Array([85,85]));
    textures.add(turbulenceTexture);
    metrics.turbulenceStatus="idle";
    const diskCount=2048,diskTexture=texture(diskCount,1),spectrumTexture=texture(768,1),besselTexture=texture(384,1,P.besselTable());
    const thetaData=new Float32Array(512*4);
    for(let i=0;i<512;i++){const angle=i/511;let lo=0,hi=1;for(let j=0;j<40;j++){const t=(lo+hi)/2;if(t+.7/(2*Math.PI)*Math.sin(2*Math.PI*t)>angle)hi=t;else lo=t;}thetaData[i*4]=(lo+hi)/2;}
    const thetaTexture=texture(512,1,thetaData),empty=texture(1,1,new Float32Array(4),1),emptyFluidFrames={times:new Float32Array([0]),layers:new Int32Array([0]),count:1};
    let fluidTextures=[empty,empty,empty],simulation=null,continuation=null,historyFrameCount=0,fluidLayerCount=1,dynamicFrames=new Map(),fluidFrameCache=null,fluidFrameCacheDirty=true,loading=null,disposed=false,target=null,profile=null,profileKey="",geometryKey="",lastTime=-1,refined=false,refinementDue=false,timer=0,ema=25,frameCounter=0,lastWall=null,budgetScale=1,lastInteractive=false,lastActive=false,renderVersion=0,gpuPollTimer=0;
    let cachedModel=null,modelKey="",cachedCamera=null,cameraKey="",driftStep=1e-4,simulationKey="",simulationSerial=0;
    const profileCache=new Map(),spectrumCache=new Map(),gpuJobs=[];
    let glowLevels=[],accumulationTargets=[],accumulationIndex=0,displayKey="",glowKey="",progressiveKey="",progressiveSamples=0;
    let skyTargets={},skyKey="",skyDeferred=false,skyLit=false,traceJitter=[0,0],skyNoiseTexture=null,traceYaw=0,skyTurn=0;
    let skyCameraExtent,skyKillingEnergy,visibleSkySpectrum,contextBasis,traceLens;
    let refineTarget=null,refineValid=false,taaTargets=[],taaIndex=0,taaValid=false,taaFrame=0;
    let band=null,bandFence=null,bandSubmitted=0,traceGain=1;
    let diagnosticRequested=false,diagnosticTimer=0,lastDiagnosticAt=-Infinity,budgetLevel=0,budget=null;
    const frames=[];
    let frameWaiting=false,lastDone=0;
    // Scientific oracles keep their deterministic center ray unless they opt
    // into the separate display-sampling checks. Four symmetric rays have zero
    // mean camera offset; no moving observation event is accumulated.
    const progressiveEnabled=verification.forceProgressive===true||Object.keys(verification).length===0;
    const progressiveLimit=verification.progressiveSamples===1?1:STATIC_JITTER.length;
    // Edge refinement, temporal resolve and display dithering are presentation
    // layers over the same rays. Oracle renderers that pass verification options
    // keep the plain single-ray image unless a check opts in explicitly.
    const enhanced=verification.displayEnhancements===true||Object.keys(verification).length===0;
    // Oracle renderers keep the sky inside the ray integral, so their radiance
    // readback stays the complete single-ray result unless a check opts in.
    const deferSky=verification.deferSky===true||Object.keys(verification).length===0;
    const volumeBackpressure=Object.keys(verification).length===0||verification.volumeBackpressure===true;
    Object.assign(metrics,{refineBuilds:0,liveRefineBuilds:0,refineWidth:0,refineHeight:0,taaFrames:0,composites:0,glowBuilds:0,diagnosticReadbacks:0,progressiveSamples:0,progressiveTarget:1,progressiveRaySamples:0,skyBuilds:0,skyDeferred:false,skyLit:false,skyTurn:0,turnReuses:0,budgetLevel,budgetTimingSource:"pending",framesInFlight:0});
    metrics.timingSource=gpuTimer?"gpu-query-pending":"cpu-submission";metrics.traceTimingSource=metrics.timingSource;metrics.compositeTimingSource=metrics.timingSource;metrics.endToEndTimingSource="cpu-submission";metrics.timingSamples=[];metrics.renderVersion=0;metrics.diagnosticPending=false;metrics.modelBuilds=0;metrics.profileBuilds=0;metrics.observerBuilds=0;metrics.spectrumBuilds=0;
    // The optional verification argument is local to a test renderer. Product
    // configuration never gains accuracy, camera, emissivity or oracle switches.
    const verificationKey=JSON.stringify(verification);
    function boundedCache(cache,key,value){cache.delete(key);cache.set(key,value);if(cache.size>8)cache.delete(cache.keys().next().value);return value;}
    function invalidateFluidFrameCache(){fluidFrameCacheDirty=true;band=null;}
    function sceneModel(){
      const key=[state.scene,state.model,state.spin,state.charge,verificationKey].join(":");
      if(key!==modelKey){
        modelKey=key;cachedModel=A.model(state);metrics.modelBuilds++;
        if(Number.isFinite(verification.outerRadius))cachedModel={...cachedModel,outer:verification.outerRadius,computationalRadius:verification.outerRadius,skyRadius:Math.max(cachedModel.skyRadius,verification.outerRadius*A.domain.skyFactor)};
        if(Number.isFinite(verification.observerDistance))cachedModel={...cachedModel,initialObserverDistance:verification.observerDistance};
        if(Number.isFinite(verification.skyRadius))cachedModel={...cachedModel,skyRadius:verification.skyRadius};
      }return cachedModel;
    }
    function opticalBackdrop(){return state.band==="radio"||state.band==="xray";}
    function showGalaxy(){
      return verification.skyEnabled!==false&&state.galaxy!==false&&state.display!=="accuracy"&&state.display!=="circular";
    }
    function defersSky(m){
      if(!deferSky)return false;
      // The optical backdrop is separate from the actual instrument band.
      // Circular polarization and diagnostic maps keep their own legends.
      if(opticalBackdrop())return state.display==="intensity"||state.display==="linear";
      return state.display==="intensity"&&((m.flow==="thermal"&&!verification.forceFullThermal)||m.flow==="vacuum");
    }
    function observer(m,yaw=(state.yaw||0)+(state.drift||0)){
      const key=[modelKey,state.tilt,state.viewZoom??state.zoom,state.flightRadius,state.flightLens,state.flightStartRadius,state.observer,state.look,yaw].join(":");
      if(key!==cameraKey){cameraKey=key;cachedCamera=A.camera({...state,yaw,drift:0},m);metrics.observerBuilds++;}return cachedCamera;
    }
    function discardFluidTextures(){
      for(const t of fluidTextures)if(t!==empty){gl.deleteTexture(t);textures.delete(t);}
      fluidTextures=[empty,empty,empty];metrics.registeredTextures=textures.size;
    }
    async function requestTurbulence(){
      metrics.turbulenceStatus="loading";
      try{
        const data=await P.loadTurbulence();
        if(disposed)return;
        gl.bindTexture(gl.TEXTURE_3D,turbulenceTexture);
        gl.texImage3D(gl.TEXTURE_3D,0,gl.RG8,data.width,data.height,data.depth,0,gl.RG,gl.UNSIGNED_BYTE,data.bytes);
        if(gl.getError()!==gl.NO_ERROR)throw new Error("MRI volume upload failed");
        metrics.turbulenceStatus="ready";
      }catch(error){
        if(disposed)return;
        metrics.turbulenceStatus="error";
        metrics.turbulenceError=error.message;
      }
      // A paused image may already have finished refining the smooth base.
      // Invalidate that image only if this source is still being viewed.
      if(A.scenes[state.scene].diskTemperature){
        geometryKey="";band=null;taaValid=false;onNeedsFrame();
      }
    }
    let releaseTimer=0,cancelUpload=null;
    function releaseVolume(){
      clearTimeout(releaseTimer);releaseTimer=0;
      if(simulationKey!=="grmhd3d")return;
      simulationSerial++;
      if(loading)P.releaseSimulation(simulationKey);
      cancelUpload?.();cancelUpload=null;
      simulationKey="";profileKey="";loading=null;simulation=null;historyFrameCount=0;fluidLayerCount=1;
      discardFluidTextures();fluidFrameCacheDirty=true;
      metrics.dataStatus="idle";metrics.dataError=null;metrics.continuationStatus="idle";
      metrics.grmhdResolution=null;metrics.grmhdFrames=0;metrics.nativeDiagnostics=null;
      metrics.solverTextureBytes=metrics.solverCpuCacheBytes=metrics.historyCpuBytes=metrics.solverMemoryBytes=metrics.totalDataMemoryBytes=0;
    }
    function updateVolumeLifetime(flow){
      if(simulationKey!=="grmhd3d")return;
      if(flow==="grmhd3d"){clearTimeout(releaseTimer);releaseTimer=0;return;}
      // A quick comparison can reuse a finished volume. A different history
      // needs the same sampler slots, and partial uploads are never reusable.
      if(!simulation||flow==="grmhd"){releaseVolume();return;}
      if(!releaseTimer)releaseTimer=setTimeout(releaseVolume,verification.volumeGraceMs??15000);
    }
    function checkUpload(){
      const error=gl.getError();
      if(error!==gl.NO_ERROR)throw new Error(`GPU 无法容纳该三维历史（WebGL ${error}）`);
    }
    async function uploadVolume(fields,metadata){
      const [nr,nt,np]=metadata.resolution,frames=metadata.times.length;
      gl.activeTexture(gl.TEXTURE0);
      for(let i=0;i<fields.length;i++){
        fluidTextures[i]=texture(nt,nr,null,np*frames,gl.RGBA16F);
        checkUpload();
      }
      // Yield between snapshots. Cancellation also resolves the pending
      // wait on hidden pages, where animation callbacks may never fire.
      for(let frame=0;frame<frames;frame++){
        const proceed=await new Promise(resolve=>{
          const id=requestAnimationFrame(()=>resolve(true));
          cancelUpload=()=>{cancelAnimationFrame(id);resolve(false);};
        });
        if(!proceed)return false;
        cancelUpload=null;
        gl.activeTexture(gl.TEXTURE0);
        const offset=frame*np;
        for(let i=0;i<fields.length;i++){
          gl.bindTexture(gl.TEXTURE_2D_ARRAY,fluidTextures[i]);
          gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,offset,nt,nr,np,gl.RGBA,gl.HALF_FLOAT,fields[i],offset*nr*nt*RGBA_COMPONENTS);
        }
        checkUpload();
      }
      return true;
    }
    function requestSimulation(m){
      const dataset=m.dataset||"grmhd-torus";
      if(simulationKey===dataset&&(simulation||loading)){
        if(simulation)onDatasetReady?.(dataset,simulation.metadata);
        return;
      }
      const serial=++simulationSerial;simulationKey=dataset;simulation=null;continuation?.destroy();continuation=null;
      discardFluidTextures();historyFrameCount=0;fluidLayerCount=1;dynamicFrames.clear();invalidateFluidFrameCache();
      metrics.dataStatus="loading";metrics.dataProgress=null;metrics.dataError=null;metrics.grmhdResolution=null;metrics.grmhdFrames=0;metrics.nativeDiagnostics=null;metrics.continuationStatus="loading";onStatus?.(dataset==="grmhd3d"?"正在校验和载入原生三维 GRMHD 快照…":"正在载入热流历史与持续求解器。");
      const layerLimit=gl.getParameter(gl.MAX_ARRAY_TEXTURE_LAYERS);
      loading=P.loadSimulation(dataset,metadata=>{
        if(disposed||serial!==simulationSerial)throw new Error("Superseded GRMHD load");
        const slices=metadata.resolution[2]??1,frames=metadata.times.length+(slices>1?0:MAX_DYNAMIC_SLOTS);
        if(frames>MAX_FLUID_FRAMES)throw new Error("GRMHD history and cache exceed the shader frame budget");
        if(frames*slices>layerLimit){
          metrics.dataError=`这组 GRMHD 数据需要 ${frames*slices} 层纹理，当前 GPU 最多支持 ${layerLimit} 层。请选择其他场景。`;
          throw new Error(metrics.dataError);
        }
        if(metadata.spin!==m.spin||metadata.charge!==m.charge)throw new Error("GRMHD dataset and selected metric disagree");
      },progress=>{
        if(disposed||serial!==simulationSerial)return;
        metrics.dataProgress=progress;onDataProgress?.();
      }).then(async data=>{
        if(disposed||serial!==simulationSerial)return;
        const {metadata,records}=data,[nr,nt,np=1]=metadata.resolution;
        const cells=nr*nt,cacheSlots=np>1?0:MAX_DYNAMIC_SLOTS,frames=metadata.times.length;
        const fields=data.fields??P.simulationFields(records,metadata);
        if(fields.some(field=>field.length!==cells*np*frames*RGBA_COMPONENTS))throw new Error("GRMHD history has an unexpected record count");
        if(np>1){
          // Only compile and allocate after capacity and integrity checks.
          if(!volumeProgram)prepareVolumeProgram();
          if(!await uploadVolume(fields,metadata))return;
          P.releaseSimulation(dataset);
        }else{
          fluidTextures=fields.map(field=>{
            const layers=new Float32Array(cells*(frames+cacheSlots)*RGBA_COMPONENTS);
            layers.set(field);return texture(nt,nr,layers,frames+cacheSlots);
          });
          checkUpload();
        }
        loading=null;simulation={metadata,exposure:data.exposure};historyFrameCount=frames;fluidLayerCount=(frames+cacheSlots)*np;
        metrics.solverTextureBytes=3*cells*fluidLayerCount*RGBA_COMPONENTS*fields[0].BYTES_PER_ELEMENT;metrics.solverCpuCacheBytes=cacheSlots*cells*RECORD_COMPONENTS*Float32Array.BYTES_PER_ELEMENT;metrics.historyCpuBytes=records?.byteLength??0;metrics.solverMemoryBytes=metrics.solverTextureBytes+metrics.solverCpuCacheBytes;metrics.totalDataMemoryBytes=metrics.solverMemoryBytes+metrics.historyCpuBytes;
        metrics.dataStatus="ready";metrics.grmhdResolution=metadata.resolution;metrics.grmhdFrames=metadata.times.length;metrics.grmhdSpin=metadata.spin;metrics.historyEndTime=metadata.times[metadata.times.length-1];metrics.latestSimulationTime=metrics.historyEndTime;metrics.solverProgressTime=metrics.historyEndTime;metrics.cacheSlots=cacheSlots;metrics.nativeDiagnostics=np>1?{maxDivB:metadata.maxDivB,maxVelocityNormError:metadata.maxVelocityNormError,frameDiagnostics:metadata.frameDiagnostics}:null;
        dynamicFrames.clear();invalidateFluidFrameCache();geometryKey="";profileKey="";
        if(np>1){metrics.continuationStatus="finite-3d";metrics.continuationFallback=false;onDatasetReady?.(dataset,metadata);onStatus?.("全局三维 GRMHD 快照已载入；后续演化由独立求解器计算。");onNeedsFrame();return;}
        const factory=globalThis.BlackHoleGrmhdContinuation;
        if(factory){
          const checkpoint=metadata.checkpoint;
          continuation=factory.create({
            historyEndTime:metrics.historyEndTime,
            workerUrl:new URL("./grmhd-worker.js?v=a230423bb1bd",rendererUrl||document.baseURI).href,
            wasmUrl:"./solver/grmhd-runtime.wasm?v=ae37ced5a61d",
            checkpointUrl:"./data/grmhd-torus.checkpoint.bin.gz?v=cca0365c3cb7",
            checkpointSpec:{sha256:checkpoint?.sha256,time:checkpoint?.time,stateCount:checkpoint?.stateCount,boundaryRows:checkpoint?.boundaryRows,boundaryWidth:checkpoint?.boundaryWidth,cells:metadata.resolution?.[0]*metadata.resolution?.[1],components:metadata.components?.length},
            onReady:info=>{metrics.continuationStatus="ready";metrics.solverProgressTime=Math.max(metrics.solverProgressTime,info.time);metrics.solverDiagnosticNames=info.diagnosticNames||[];if(A.scenes[state.scene].flow==="grmhd")onStatus?.("热流检查点已恢复；播放会在后台分批推进。");onNeedsFrame();},
            onProgress:info=>{metrics.continuationStatus=info.status;metrics.solverProgressTime=Math.max(metrics.solverProgressTime,info.latestTime||info.simulationTime||metrics.solverProgressTime);metrics.solverStepRate=info.stepRate||0;metrics.pendingSnapshots=info.pendingSnapshots||0;onNeedsFrame();},
            onSnapshot:entry=>{if(!uploadDynamicSnapshot(entry))return;metrics.solverDiagnostics=entry.diagnostics;metrics.latestSimulationTime=Math.max(metrics.latestSimulationTime,entry.time);onNeedsFrame();},
            onError:error=>{metrics.continuationStatus=error.kind==="load"?"unavailable":"failed";metrics.continuationError=error.message;metrics.continuationFallback=true;onStatus?.(error.kind==="load"?"持续求解器未能加载，已回退到有限片段播放。":"持续求解器停止，保留最后有效画面并回退到有限片段。");onNeedsFrame();}
          });
          metrics.continuationStatus="loading";
          continuation.start();
        } else {
          metrics.continuationStatus="unavailable";metrics.continuationFallback=true;onStatus?.("当前浏览器不支持持续求解，已回退到有限片段播放。");
        }
        if(A.scenes[state.scene].flow==="grmhd")onStatus?.("热流历史已载入；播放可继续生成 t>800 的状态。");
        onNeedsFrame();
      }).catch(error=>{
        if(disposed||serial!==simulationSerial)return;
        if(loading&&dataset==="grmhd3d")P.releaseSimulation(dataset);
        loading=null;simulation=null;discardFluidTextures();historyFrameCount=0;fluidLayerCount=1;dynamicFrames.clear();invalidateFluidFrameCache();
        metrics.dataStatus="error";metrics.dataError??="GRMHD 历史未能载入，请选择热盘场景或刷新重试。";
        metrics.continuationStatus="unavailable";onStatus?.(metrics.dataError);console.error("GRMHD history unavailable",error);onNeedsFrame();
      });
    }
    function upload(t,width,data){gl.bindTexture(gl.TEXTURE_2D,t);gl.texSubImage2D(gl.TEXTURE_2D,0,0,0,width,1,gl.RGBA,gl.FLOAT,data);}
    function uploadLayer(t,layer,data){gl.bindTexture(gl.TEXTURE_2D_ARRAY,t);gl.texSubImage3D(gl.TEXTURE_2D_ARRAY,0,0,0,layer,HISTORY_WIDTH,HISTORY_WIDTH,1,gl.RGBA,gl.FLOAT,data);}
    function uploadDynamicSnapshot(entry){
      if(!simulation||entry.records.length!==HISTORY_CELLS*RECORD_COMPONENTS)return false;
      const layer=historyFrameCount+(entry.slot%MAX_DYNAMIC_SLOTS);
      const [fluid,velocity,magnetic]=P.simulationFields(entry.records,simulation.metadata);
      uploadLayer(fluidTextures[0],layer,fluid);uploadLayer(fluidTextures[1],layer,velocity);uploadLayer(fluidTextures[2],layer,magnetic);
      dynamicFrames.set(entry.slot%MAX_DYNAMIC_SLOTS,{...entry,layer});if(dynamicFrames.size>MAX_DYNAMIC_SLOTS)dynamicFrames.delete(dynamicFrames.keys().next().value);invalidateFluidFrameCache();geometryKey="";return true;
    }
    function sampler(p,name,unit,t,array=false){if(p.u[name]===undefined)return;gl.activeTexture(gl.TEXTURE0+unit);gl.bindTexture(array?gl.TEXTURE_2D_ARRAY:gl.TEXTURE_2D,t);gl.uniform1i(p.u[name],unit);}
    function deleteTarget(buffer){
      if(!buffer)return;
      // Rebuilding a render target also unregisters its textures, avoiding stale
      // entries and duplicate deletion when quality or output size changes.
      buffer.images.forEach(t=>{gl.deleteTexture(t);textures.delete(t);});gl.deleteFramebuffer(buffer.fbo);metrics.registeredTextures=textures.size;
    }
    function discardTarget(){
      deleteTarget(target);target=null;accumulationTargets.forEach(deleteTarget);accumulationTargets=[];progressiveSamples=0;progressiveKey="";
      deleteTarget(refineTarget);refineTarget=null;refineValid=false;taaTargets.forEach(deleteTarget);taaTargets=[];taaValid=false;skyKey="";
    }
    // slots names the colour attachment of each image; outputs without an
    // image are routed to NONE and cost no memory or bandwidth.
    function createTarget(width,height,count,format=gl.RGBA32F,slots=Array.from({length:count},(_,i)=>i)){
      const fbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);
      const images=slots.map(slot=>{const t=texture(width,height,null,0,format);gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0+slot,gl.TEXTURE_2D,t,0);return t;});
      gl.drawBuffers(Array.from({length:Math.max(...slots)+1},(_,i)=>slots.includes(i)?gl.COLOR_ATTACHMENT0+i:gl.NONE));
      if(gl.checkFramebufferStatus(gl.FRAMEBUFFER)!==gl.FRAMEBUFFER_COMPLETE){deleteTarget({fbo,images});throw new Error("Physical render framebuffer incomplete");}
      return {fbo,images,width,height};
    }
    // The escape map is the fourth attachment only while the sky is deferred.
    function ensureTarget(width,height){
      const count=skyDeferred?4:3;
      if(target?.width===width&&target?.height===height&&target.images.length===count)return;discardTarget();target=createTarget(width,height,count);
    }
    function accumulateSample(){
      // The escape map is averaged with the same weights as the radiance. A mode
      // switch at unchanged size restarts sampling, so stale targets hold nothing.
      const count=skyDeferred?3:2;
      if(accumulationTargets.length&&accumulationTargets[0].images.length!==count){accumulationTargets.forEach(deleteTarget);accumulationTargets=[];}
      if(!accumulationTargets.length)accumulationTargets=[createTarget(target.width,target.height,count),createTarget(target.width,target.height,count)];
      const previous=accumulationTargets[accumulationIndex];accumulationIndex=1-accumulationIndex;const next=accumulationTargets[accumulationIndex],p=accumulateProgram;
      // Explicit ping-pong averaging does not require EXT_float_blend and never
      // samples a texture attached to the framebuffer currently being written.
      gl.bindFramebuffer(gl.FRAMEBUFFER,next.fbo);gl.viewport(0,0,target.width,target.height);gl.useProgram(p.p);
      sampler(p,"uImage",0,target.images[0]);sampler(p,"uStokes",1,target.images[1]);sampler(p,"uPreviousImage",2,previous.images[0]);sampler(p,"uPreviousStokes",3,previous.images[1]);sampler(p,"uSky",4,skyDeferred?target.images[3]:diskTexture);sampler(p,"uPreviousSky",5,skyDeferred?previous.images[2]:diskTexture);gl.uniform1i(p.u.uHasSky,skyDeferred?1:0);
      gl.uniform1f(p.u.uWeight,1/(progressiveSamples+1));gl.drawArrays(gl.TRIANGLES,0,6);
    }
    function accumulated(){return progressiveSamples>0&&metrics.progressiveTarget>1;}
    function baseImages(){return accumulated()?accumulationTargets[accumulationIndex].images:target.images;}
    function displayImages(){
      const base=baseImages();
      if(refineValid&&refineTarget)return [refineTarget.images[0],base[1],base[2]];
      if(taaValid&&taaTargets.length)return [taaTargets[taaIndex].images[0],base[1],base[2]];
      return base;
    }
    // The refinement target only needs radiance; the shader's other two outputs
    // are routed to NONE so the finer grid costs a single RGBA32F attachment.
    // A deferred sky adds the escape map at the kernel's fourth output.
    function ensureRefineTarget(width,height){
      const count=skyDeferred?2:1;
      if(refineTarget?.width===width&&refineTarget?.height===height&&refineTarget.images.length===count)return refineTarget;
      deleteTarget(refineTarget);refineTarget=null;refineTarget=createTarget(width,height,count,gl.RGBA32F,skyDeferred?[0,3]:[0]);return refineTarget;
    }
    function skyMapImage(){
      if(refineValid&&refineTarget?.images.length===2)return refineTarget.images[1];
      return accumulated()&&accumulationTargets[accumulationIndex]?.images.length===3?accumulationTargets[accumulationIndex].images[2]:target.images[3];
    }
    // Cube faces in GL order (+X,-X,+Y,-Y,+Z,-Z): columns map the face
    // coordinates (s,t,1) to a direction, matching the cube map lookup rule.
    const CUBE_FACES=[[0,0,-1,0,-1,0,1,0,0],[0,0,1,0,-1,0,-1,0,0],[1,0,0,0,0,1,0,1,0],[1,0,0,0,0,-1,0,-1,0],[1,0,0,0,-1,0,0,0,1],[-1,0,0,0,-1,0,0,0,-1]];
    function bakeSkyNoise(){
      // fbm's finest octave spans about 70 cycles per radian; 512 texels per
      // face resolves it. Half float keeps the [0,1] noise to 11 bits (6 MB).
      const size=512,t=gl.createTexture();gl.bindTexture(gl.TEXTURE_CUBE_MAP,t);gl.texStorage2D(gl.TEXTURE_CUBE_MAP,1,gl.RG16F,size,size);
      for(const parameter of [gl.TEXTURE_WRAP_S,gl.TEXTURE_WRAP_T,gl.TEXTURE_WRAP_R])gl.texParameteri(gl.TEXTURE_CUBE_MAP,parameter,gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MIN_FILTER,gl.LINEAR);gl.texParameteri(gl.TEXTURE_CUBE_MAP,gl.TEXTURE_MAG_FILTER,gl.LINEAR);
      const fbo=gl.createFramebuffer();gl.bindFramebuffer(gl.FRAMEBUFFER,fbo);gl.drawBuffers([gl.COLOR_ATTACHMENT0]);gl.viewport(0,0,size,size);gl.useProgram(skyBakeProgram.p);
      CUBE_FACES.forEach((face,i)=>{gl.framebufferTexture2D(gl.FRAMEBUFFER,gl.COLOR_ATTACHMENT0,gl.TEXTURE_CUBE_MAP_POSITIVE_X+i,t,0);gl.uniformMatrix3fv(skyBakeProgram.u.uFace,false,face);gl.drawArrays(gl.TRIANGLES,0,6);});
      gl.deleteFramebuffer(fbo);resources.push(()=>gl.deleteTexture(t));return t;
    }
    // A distant critical-cone approximation in the trace's lens units.
    // Perspective, aberration and the spin offset apply equally to the
    // vacuum sky and to the disk; close views use the integrated rays.
    function projectedShadow(model){
      const spin=model.spin*Math.cos(state.tilt*Math.PI/180);
      const speed=Math.sqrt(2/metrics.observerDistance);
      const radius=Math.sqrt(27)*(1-model.charge**2/6)*Math.sqrt(1-speed*speed);
      return {radius:radius/(state.observer==="infall"?1+speed:1),offset:.125*spin,aspect:1-.055*spin*spin};
    }
    // Disk light plus the star field. Settled frames evaluate it once per output
    // pixel; interactive frames cap it at one megapixel so the sky pass cannot
    // take the ray budget during a drag. The escape map itself stays RGBA32F
    // because a direction needs more than eleven bits to place a star.
    function renderSky(size,quality){
      const kind=quality?"quality":"interactive",key=[renderVersion,refineValid,kind,skyTurn,size.width,size.height].join(":");if(key===skyKey)return skyTargets[kind].images[0];
      const fit=quality?1:Math.min(1,Math.sqrt(1e6/(size.width*size.height))),width=Math.max(1,Math.floor(size.width*fit)),height=Math.max(1,Math.floor(size.height*fit));
      let sky=skyTargets[kind];if(sky?.width!==width||sky?.height!==height){deleteTarget(sky);sky=skyTargets[kind]=createTarget(width,height,1,gl.RGBA16F);}
      skyNoiseTexture??=bakeSkyNoise();
      const p=skyProgram,started=performance.now();gl.bindFramebuffer(gl.FRAMEBUFFER,sky.fbo);gl.viewport(0,0,width,height);gl.useProgram(p.p);
      const model=sceneModel(),distance=metrics.observerDistance;
      const vacuum=enhanced&&model.flow==="vacuum"&&state.band==="visible"&&state.display==="intensity"&&distance>22;
      if(vacuum){
        const shadow=projectedShadow(model);
        gl.uniform4f(p.u.uLens,Math.min(1,(distance-22)/22),distance/shadow.radius,shadow.offset,shadow.aspect);
        gl.uniform1f(p.u.uLensPixel,size.width/(width*traceLens*shadow.radius));
      }else gl.uniform4f(p.u.uLens,0,0,0,1);
      // Creating the LUT binds the active 2D unit, so allocate it before
      // assigning the foreground and status samplers on the first band change.
      if(opticalBackdrop())visibleSkySpectrum??=texture(768,1,A.spectralTable("visible",6500).data);
      gl.uniform1i(p.u.uOuterContext,contextBasis?1:0);
      if(contextBasis)gl.uniformMatrix3fv(p.u.uContextBasis,false,contextBasis);
      sampler(p,"uStatus",4,target.images[2]);sampler(p,"uForeground",5,displayImages()[0]);
      sampler(p,"uSkyMap",1,skyMapImage());sampler(p,"uSpectrum",2,opticalBackdrop()?visibleSkySpectrum:spectrumTexture);
      gl.activeTexture(gl.TEXTURE3);gl.bindTexture(gl.TEXTURE_CUBE_MAP,skyNoiseTexture);gl.uniform1i(p.u.uSkyNoise,3);
      // Refined maps are traced on pixel centres. A single trace carries its own
      // jitter; an accumulated map carries the mean of the static pattern.
      let offset=traceJitter;
      if(accumulated()){offset=[0,0];for(let i=0;i<progressiveSamples;i++){offset[0]+=STATIC_JITTER[i][0]/progressiveSamples;offset[1]+=STATIC_JITTER[i][1]/progressiveSamples;}}
      gl.uniform2fv(p.u.uCameraExtent,skyCameraExtent);gl.uniform4fv(p.u.uKillingEnergy,skyKillingEnergy);
      if(p.u.uStarScale!=null)gl.uniform1f(p.u.uStarScale,sceneModel().starScale??.32);
      gl.uniform2f(p.u.uOffset,refineValid?0:offset[0]/target.width,refineValid?0:offset[1]/target.height);gl.uniform2f(p.u.uTurn,Math.cos(skyTurn),Math.sin(skyTurn));gl.uniform1f(p.u.uFootprint,verification.starFootprint===false?0:1);
      const query=startTiming();gl.drawArrays(gl.TRIANGLES,0,6);finishTiming(query,"sky",performance.now()-started);skyKey=key;metrics.skyBuilds++;metrics.skyWidth=width;metrics.skyHeight=height;return sky.images[0];
    }
    // Eight balanced strata cover both axes without a biased mean offset.
    const phases=[[1,-3],[-1,3],[5,1],[-3,-5],[-5,5],[-7,-1],[3,7],[7,-7]].map(pair=>pair.map(v=>v/16));
    function resolveTemporal(size,sameView){
      // Cap the two half-float targets at about 20 MB total. Native output
      // size is an upper bound, including small screens and fractional DPR.
      const scale=Math.min(3,size.width/target.width,size.height/target.height,Math.sqrt(1250000/metrics.raySamples));
      const width=Math.round(target.width*scale),height=Math.round(target.height*scale);
      if(taaTargets[0]?.width!==width||taaTargets[0]?.height!==height){
        taaTargets.forEach(deleteTarget);
        taaTargets=[createTarget(width,height,1,gl.RGBA16F),createTarget(width,height,1,gl.RGBA16F)];
        taaValid=false;
      }
      const previous=taaTargets[taaIndex],p=resolveProgram;taaIndex=1-taaIndex;const next=taaTargets[taaIndex];
      gl.bindFramebuffer(gl.FRAMEBUFFER,next.fbo);gl.viewport(0,0,width,height);gl.useProgram(p.p);
      sampler(p,"uCurrent",0,target.images[0]);sampler(p,"uHistory",1,previous.images[0]);
      const reuse=taaValid&&sameView;
      gl.uniform1i(p.u.uHasHistory,reuse?1:0);gl.uniform2fv(p.u.uOffset,traceJitter);
      gl.drawArrays(gl.TRIANGLES,0,6);taaValid=true;metrics.taaFrames++;metrics.taaWidth=width;metrics.taaHeight=height;
      return reuse?previous.images[0]:null;
    }
    function refineEdges(size,quality){
      // Trace finer than the coarse grid only where an edge needs it. If the coarse
      // grid already nears the output resolution there is nothing to gain.
      const model=sceneModel(),scale=Math.min(model.diskTemperature?3:2,size.width/target.width);
      if(scale<1.2){refineValid=false;return;}
      const cap=model.flow==="grmhd3d"?128000:4.2e6;
      const area=target.width*target.height*scale*scale,limit=scale*Math.min(1,Math.sqrt(cap/area));
      const fine={width:Math.round(target.width*limit),height:Math.round(target.height*limit)};
      if(!render(size,quality,target,[0,0],fine))return;
      refineValid=true;displayKey="";glowKey="";skyKey="";
    }
    // Halo profile: weight of each pyramid level, finest first. Level k has
    // texels of 2^(k+1) lines at 1080p. The total, .144, matches the energy of
    // the former two-ring kernel (.104 + .04).
    const GLOW_WEIGHTS=[.012,.024,.034,.03,.022,.013,.009];
    function updateGlow(size,image,stars){
      const key=[renderVersion,skyTurn,stars?metrics.skyBuilds:0,size.width,size.height].join(":");if(key===glowKey)return;
      // The base is 540 lines tall at any output above that, so level texels
      // stay a fixed fraction of the frame height.
      const levels=[];let height=Math.max(8,Math.min(size.height,540)),width=Math.max(8,Math.round(height*size.width/size.height));
      for(let k=0;k<GLOW_WEIGHTS.length&&Math.min(width,height)>=4;k++){levels.push([width,height]);width=Math.max(1,Math.ceil(width/2));height=Math.max(1,Math.ceil(height/2));}
      if(glowLevels.length!==levels.length||glowLevels.some((level,k)=>level.down.width!==levels[k][0]||level.down.height!==levels[k][1])){
        glowLevels.forEach(level=>{deleteTarget(level.down);deleteTarget(level.up);});
        glowLevels=levels.map(([w,h])=>({down:createTarget(w,h,1,gl.RGBA16F),up:createTarget(w,h,1,gl.RGBA16F)}));
      }
      const started=performance.now(),query=startTiming(),pass=(target,program)=>{gl.bindFramebuffer(gl.FRAMEBUFFER,target.fbo);gl.viewport(0,0,target.width,target.height);gl.useProgram(program.p);};
      pass(glowLevels[0].down,glowPrefilterProgram);sampler(glowPrefilterProgram,"uImage",0,image);
      if(stars)sampler(glowPrefilterProgram,"uStars",1,stars);else gl.uniform1i(glowPrefilterProgram.u.uStars,0);
      gl.uniform1i(glowPrefilterProgram.u.uAddStars,stars?1:0);gl.uniform2f(glowPrefilterProgram.u.uLevel,glowLevels[0].down.width,glowLevels[0].down.height);gl.drawArrays(gl.TRIANGLES,0,6);
      for(let k=1;k<glowLevels.length;k++){const from=glowLevels[k-1].down;pass(glowLevels[k].down,glowDownProgram);sampler(glowDownProgram,"uImage",0,from.images[0]);gl.uniform2f(glowDownProgram.u.uTexel,1/from.width,1/from.height);gl.drawArrays(gl.TRIANGLES,0,6);}
      for(let k=glowLevels.length-1;k>=0;k--){
        const level=glowLevels[k],coarser=glowLevels[k+1]?.up;pass(level.up,glowUpProgram);
        sampler(glowUpProgram,"uImage",0,level.down.images[0]);sampler(glowUpProgram,"uCoarser",1,(coarser||level.down).images[0]);
        gl.uniform1i(glowUpProgram.u.uHasCoarser,coarser?1:0);gl.uniform1f(glowUpProgram.u.uWeight,GLOW_WEIGHTS[k]);gl.uniform2f(glowUpProgram.u.uTexel,coarser?1/coarser.width:0,coarser?1/coarser.height:0);gl.drawArrays(gl.TRIANGLES,0,6);
      }
      finishTiming(query,"glow",performance.now()-started);glowKey=key;metrics.glowBuilds++;metrics.glowLevels=glowLevels.length;
    }
    function glowImage(){return glowLevels[0].up.images[0];}
    function updateProfile(m){
      const key=[state.scene,m.spin,m.charge,m.outer,state.band,verification.spectrumReferenceTemperature].join(":");if(key===profileKey)return;profileKey=key;
      const sourceInner=m.flow==="grmhd3d"?simulation?.metadata.innerRadius:null,diskKey=[state.scene,m.spin,m.charge,m.outer,m.massRate,sourceInner].join(":");let disk=profileCache.get(diskKey);
      if(!disk){disk=m.flow==="vacuum"||m.flow==="grmhd3d"?{data:new Float32Array(diskCount*4),count:diskCount,constants:R.inflowConstants(m.spin,m.charge),inner:sourceInner??m.horizon*1.0001,outer:m.outer,peakTemperature:25000}:A.diskProfile(m,diskCount);boundedCache(profileCache,diskKey,disk);metrics.profileBuilds++;}
      upload(diskTexture,diskCount,disk.data);
      const temperature=verification.spectrumReferenceTemperature??(m.recorded?1e11:disk.peakTemperature),spectrumKey=[state.band,temperature].join(":");let spectrum=spectrumCache.get(spectrumKey);
      if(!spectrum){spectrum=A.spectralTable(state.band,temperature);boundedCache(spectrumCache,spectrumKey,spectrum);metrics.spectrumBuilds++;}
      upload(spectrumTexture,768,spectrum.data);profile={...disk,reference:spectrum.reference*(m.recorded?1e3*.02:1)};
      if(m.recorded)requestSimulation(m);
    }
    function timing(kind,ms,source,version,frame){
      // Completion polling can observe several frames together; an older
      // completion must not overwrite the newest displayed timing.
      if(frame>=(metrics[kind+"TimingFrame"]??-1)){metrics[kind+"Ms"]=ms;metrics[kind+"TimingSource"]=source;metrics[kind+"TimingFrame"]=frame;}
      if(kind==="trace"||kind==="composite")metrics.timingSource=metrics.traceTimingSource===metrics.compositeTimingSource?metrics.traceTimingSource:"mixed";
      metrics.timingSamples.push({kind,ms,source,version,frame});if(metrics.timingSamples.length>240)metrics.timingSamples.splice(0,metrics.timingSamples.length-240);
    }
    function deleteJob(job){if(job.query)gl.deleteQuery(job.query);if(job.fence)gl.deleteSync(job.fence);if(job.buffer)gl.deleteBuffer(job.buffer);}
    function diagnosticMetrics(data,version,time,frame=frameCounter){
      let unfinished=0,invalid=0;for(let i=0;i<data.length;i+=4){if(data[i]===0)unfinished++;if(data[i]===4)invalid++;}
      if(frame<(metrics.diagnosticFrame??-1))return;
      metrics.unfinishedRays=unfinished;metrics.invalidRays=invalid;// Keep the original diagnostic frame/time fields beside the buffer version.
      metrics.diagnosticFrame=frame;metrics.diagnosticVersion=version;metrics.diagnosticTime=time;metrics.diagnosticCurrent=version===renderVersion;
    }
    // Keep frame fences in submission order, independent of the bounded
    // diagnostic query history. One poll can observe several completions:
    // count that interval once and discard it if it spans different grids.
    function finishFrames(now){
      const first=frames[0];
      let count=0,valid=true;
      while(frames.length){
        const job=frames[0],status=gl.clientWaitSync(job.fence,0,0);
        if(status===gl.TIMEOUT_EXPIRED)break;
        if(status===gl.WAIT_FAILED||job.samples!==first.samples)valid=false;
        if(status!==gl.WAIT_FAILED&&!verification.disableTimers&&job.version===renderVersion){
          timing("endToEnd",now-job.start,"gpu-fence-wall-upper-bound",job.version,job.frame);
        }
        deleteJob(job);frames.shift();count++;
      }
      if(!count)return;
      const busy=(now-Math.max(lastDone,first.start))/count;
      lastDone=now;
      if(valid&&first.samples&&first.samples===budget?.samples&&!document.hidden&&busy>0&&now-first.start<1000){
        budget.samples.push(busy);budget.lastSignal=now;
        metrics.busyMs=busy;metrics.budgetTimingSource="fence-busy";
      }
      const wake=frameWaiting||metrics.volumeGpuBusy;
      metrics.framesInFlight=frames.length;metrics.volumeGpuBusy=frames.some(job=>job.volume);
      frameWaiting=false;
      if(wake&&!document.hidden)onNeedsFrame();
    }
    function pollGpuJobs(){
      gpuPollTimer=0;if(disposed)return;const now=performance.now(),disjoint=gpuTimer&&gl.getParameter(gpuTimer.GPU_DISJOINT_EXT);let diagnosticFinished=false;
      finishFrames(now);
      for(let i=gpuJobs.length-1;i>=0;i--){
        const job=gpuJobs[i];let ready;
        // Old timing queries remain useful under GPU backlog. Only image
        // diagnostics are version-specific; wait for their fence before reuse.
        if(job.query)ready=disjoint||gl.getQueryParameter(job.query,gl.QUERY_RESULT_AVAILABLE);
        else {const status=gl.clientWaitSync(job.fence,0,0);ready=status!==gl.TIMEOUT_EXPIRED;if(status===gl.WAIT_FAILED)job.failed=true;}
        // Reading a buffer also waits for later passes of the same frame to be
        // decoded, including their first pipeline build. Let them finish first.
        if(!ready||(job.kind==="diagnostic"&&!job.failed&&frames.some(entry=>entry.frame<=job.frame)))continue;
        // Every asynchronous result belongs to exactly one float-buffer render.
        // A camera/physics/quality change makes all older diagnostics obsolete.
        if(!job.failed){
          if(job.query){
            const ms=disjoint?job.cpu:gl.getQueryParameter(job.query,gl.QUERY_RESULT)/1e6;timing(job.kind,ms,disjoint?"cpu-submission-disjoint":"gpu-query",job.version,job.frame);
          }else if(job.kind==="diagnostic"){
            // Moving frames may finish after the observation advances. Publish
            // their provenance with diagnosticCurrent=false rather than starving
            // slow devices of every sampled diagnostic; settling still reads exactly.
            const data=new Float32Array(job.length);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,job.buffer);gl.getBufferSubData(gl.PIXEL_PACK_BUFFER,0,data);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);diagnosticMetrics(data,job.version,job.time,job.frame);
          }
        }
        if(job.kind==="diagnostic")diagnosticFinished=true;
        deleteJob(job);gpuJobs.splice(i,1);
      }
      metrics.diagnosticPending=gpuJobs.some(job=>job.kind==="diagnostic"&&job.version===renderVersion);
      if(diagnosticFinished&&diagnosticRequested&&!document.hidden)onNeedsFrame();
      if(gpuJobs.length||frames.length)gpuPollTimer=setTimeout(pollGpuJobs,4);
    }
    function enqueueJob(job){
      gpuJobs.push(job);if(gpuJobs.length>24){
        // Retain the single diagnostic PBO until its fence completes. Timing
        // history is bounded independently so backlog cannot multiply readbacks.
        let index=gpuJobs.findIndex(entry=>entry.kind!=="diagnostic"&&entry.kind!=="trace");
        if(index<0)index=gpuJobs.findIndex(entry=>entry.kind!=="diagnostic");
        const old=gpuJobs.splice(index,1)[0];deleteJob(old);
      }if(!gpuPollTimer)gpuPollTimer=setTimeout(pollGpuJobs,4);
    }
    function startTiming(){if(!gpuTimer)return null;const query=gl.createQuery();gl.beginQuery(gpuTimer.TIME_ELAPSED_EXT,query);return query;}
    function finishTiming(query,kind,cpu){
      if(query){gl.endQuery(gpuTimer.TIME_ELAPSED_EXT);enqueueJob({query,kind,cpu,version:renderVersion,frame:frameCounter});}
      else timing(kind,cpu,"cpu-submission",renderVersion,frameCounter);
    }
    function queueDiagnostic(force=false){
      if(verification.disableTimers||!diagnosticRequested||disposed||document.hidden||!target)return;
      // At most one full PBO readback is in flight. Keep the newest request, not
      // a queue of obsolete frames, and obtain exact counts after settling.
      if(gpuJobs.some(job=>job.kind==="diagnostic"))return;
      const wait=DIAGNOSTIC_INTERVAL-(performance.now()-lastDiagnosticAt);
      if(!force&&wait>0){if(!diagnosticTimer)diagnosticTimer=setTimeout(()=>{diagnosticTimer=0;onNeedsFrame();},wait);return;}
      clearTimeout(diagnosticTimer);diagnosticTimer=0;diagnosticRequested=false;lastDiagnosticAt=performance.now();
      gl.bindFramebuffer(gl.FRAMEBUFFER,target.fbo);
      const length=target.width*target.height*4,buffer=gl.createBuffer();gl.bindBuffer(gl.PIXEL_PACK_BUFFER,buffer);gl.bufferData(gl.PIXEL_PACK_BUFFER,length*4,gl.STREAM_READ);
      gl.readBuffer(gl.COLOR_ATTACHMENT2);gl.readPixels(0,0,target.width,target.height,gl.RGBA,gl.FLOAT,0);gl.readBuffer(gl.COLOR_ATTACHMENT0);gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);
      const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);enqueueJob({kind:"diagnostic",buffer,fence,length,version:renderVersion,time:state.time,frame:frameCounter});gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.flush();metrics.diagnosticPending=true;metrics.diagnosticReadbacks++;
    }
    function adaptBudget(m,size,active,duration,now){
      if(Number.isFinite(verification.rayBudget))return;
      if(!active){
        // A pause interrupts the sampling window, but does not invalidate
        // measured costs if the same grid and rendering path are resumed.
        if(budget&&!budget.idle){budget.samples=[];budget.direction=0;budget.idle=true;}
        return;
      }
      // Eased zoom changes the view every frame. A partial preview would
      // never finish, and an oversized last draw can stall the first settled
      // fence on Metal. Fit only these paused radio previews in one strip.
      const zoomPreview=m.flow==="grmhd"&&state.paused&&state.viewZoom!==state.zoom;
      const key=[state.scene,state.band,state.display,size.width,size.height,state.density,zoomPreview,
        m.diskTemperature&&!state.interacting,m.recorded&&Boolean(simulation),m.diskTemperature&&metrics.turbulenceStatus].join(":");
      if(budget?.key!==key){
        const levels=budgetLevels(m,size,zoomPreview);
        budget={key,levels,samples:[],lastSignal:0,resumed:0,load:1,stable:false,direction:0,changes:[]};
        budgetLevel=levels.length-1;budgetScale=levels[budgetLevel].scale;
        metrics.budgetLevel=budgetLevel;metrics.budgetTimingSource="frame-wall";ema=25;
      }
      if(budget.idle){budget.idle=false;budget.resumed=now;}
      if(!budget.lastSignal||now-Math.max(budget.lastSignal,budget.resumed)>1000){
        // Without a recent fence, elapsed frame time is only a scheduling
        // fallback. Do not mix those estimates into the measured cost curve.
        if(budget.lastSignal){budget=null;metrics.budgetTimingSource="frame-wall";return;}
        if(!(duration>0&&duration<1000))return;
        ema=.9*ema+.1*duration;
        if(frameCounter%12===0){
          if(ema>FRAME_TARGET&&budgetLevel>0)selectLevel(budgetLevel-1);
          else if(ema<24&&budgetLevel<budget.levels.length-1)selectLevel(budgetLevel+1);
        }
        return;
      }
      const samples=budget.samples;
      const slow=!budget.stable&&samples.length>=3&&samples.slice(0,3).every(ms=>ms>75);
      if(!slow&&samples.length<9)return;
      const sorted=samples.splice(0,slow?3:9).sort((a,b)=>a-b);
      const median=sorted[Math.floor(sorted.length/2)];
      const kept=sorted.filter(ms=>ms>=.67*median&&ms<=1.5*median);
      const cost=Math.max(1,Math.round(slow?median:kept.reduce((sum,ms)=>sum+ms,0)/kept.length));
      ema=cost;
      if(budget.stable)checkLoad(cost,now);
      else measureLevel(cost,now);
    }
    function selectLevel(level,now){
      if(level===budgetLevel)return;
      // Jobs hold the old array. Their fences still bound the queue but can
      // no longer contribute a sample to this level, even on a quick return.
      budget.samples=[];
      if(budget.settled)budget.changes.push(now);
      budgetLevel=level;budgetScale=budget.levels[level].scale;metrics.budgetLevel=level;
    }
    function bestLevel(){
      const {levels,load}=budget,minimum=Math.min(...levels.map(level=>level.cost??Infinity));
      // Past the frame target, extra rays must also cost less per ray. A
      // volume tier that needs one more batch otherwise loses frames for
      // little detail.
      let best=0,rate=0;
      levels.forEach((level,i)=>{
        if(!level.cost)return;
        const gain=level.rays/level.cost;
        if(level.cost*load<=FRAME_TARGET||(level.cost<=COST_RATIO*minimum&&gain>rate))best=i;
        rate=Math.max(rate,gain);
      });
      return best;
    }
    function measureLevel(cost,now){
      const levels=budget.levels,top=levels.length-1;
      levels[budgetLevel].cost=cost/budget.load;
      // Probe across plateaus before rejecting a costly grid. A volume's
      // entire range lies below 64k, so compare its requested tier and floor.
      if(!budget.settled){
        const middle=Math.max(0,levels.findLastIndex(level=>level.rays<=64000));
        if(!levels[top].cost||levels[top].cost>FRAME_TARGET){
          if(!levels[middle].cost)return selectLevel(middle,now);
          if(levels[middle].cost>FRAME_TARGET&&!levels[0].cost)return selectLevel(0,now);
          if(levels[0].cost&&levels[middle].cost>Math.max(FRAME_TARGET,COST_RATIO*levels[0].cost)){
            if(middle>1&&!levels[1].cost)return selectLevel(1,now);
          }else if(top>middle+1&&!levels[top-1].cost)return selectLevel(top-1,now);
        }
        if(!levels[top].cost)return selectLevel(top,now);
      }
      selectLevel(bestLevel(),now);
      budget.stable=true;budget.settled=true;
    }
    function checkLoad(cost,now){
      const levels=budget.levels,current=levels[budgetLevel],ratio=cost/current.cost;
      let direction=0;
      if(ratio>1.2*budget.load)direction=1;
      if(ratio<.8*budget.load)direction=-1;
      if(!direction||direction!==budget.direction){budget.direction=direction;return;}
      budget.changes=budget.changes.filter(time=>now-time<30000);
      if(budget.changes.length>=2)return;
      budget.direction=0;budget.load=Math.abs(ratio-1)<.15?1:ratio;
      const best=bestLevel();
      // Only spend a probe when a second switch is available to return.
      if(direction>0&&cost>FRAME_TARGET*COST_RATIO&&budgetLevel>0&&!budget.changes.length){
        const rays=current.rays*FRAME_TARGET/cost;
        const lower=Math.max(0,levels.findLastIndex(level=>level.rays<=rays));
        if(!levels[lower].cost&&(best<=lower||best===budgetLevel)){
          budget.stable=false;selectLevel(lower,now);return;
        }
      }
      selectLevel(best,now);
    }
    function fluidFrameUniforms(){
      if(!simulation)return emptyFluidFrames;
      if(!fluidFrameCacheDirty&&fluidFrameCache)return fluidFrameCache;
      const dynamic=Array.from(dynamicFrames.values()).sort((a,b)=>a.time-b.time);
      // Once the circular cache has moved past a gap, retaining the old 0–800
      // history would make the shader interpolate across missing physical time.
      // Dropping that history makes the gap explicit: out-of-window emission is
      // zero and the UI reports a history-missing diagnostic.
      const keepHistory=!dynamic.length||dynamic[0].time<=metrics.historyEndTime+20.0001;
      const frames=[];
      if(keepHistory)for(let i=0;i<historyFrameCount;i++)frames.push({time:simulation.metadata.times[i],layer:i});
      for(const entry of dynamic)frames.push({time:entry.time,layer:entry.layer});
      frames.sort((a,b)=>a.time-b.time);
      const count=Math.min(MAX_FLUID_FRAMES,frames.length),times=new Float32Array(MAX_FLUID_FRAMES),layers=new Int32Array(MAX_FLUID_FRAMES);
      for(let i=0;i<count;i++){times[i]=frames[i].time;layers[i]=frames[i].layer;}
      metrics.historyMissing=Boolean(dynamic.length&&!keepHistory);
      fluidFrameCache={times,layers,count};fluidFrameCacheDirty=false;return fluidFrameCache;
    }
    // Test the real, rounded grids. Small viewports, the settled afterglow
    // floor and native volume tiers can collapse several requests into one.
    function budgetLevels(m,size,zoomPreview){
      const requested=state.density||160000,volume=m.flow==="grmhd3d";
      const top=volume?A.samplingTier(requested).volumeActive:Math.min(zoomPreview?STOKES_BAND:240000,requested);
      const steps=volume?A.samplingTiers.map(tier=>tier.volumeActive):[16000,32000,64000,128000];
      const floor=volume?16000:0,range=volume?top-floor:requested,levels=[];
      for(const cap of [...steps.filter(value=>value<top),top]){
        const scale=range?(cap-floor)/range:1;
        const grid=traceGrid(m,size,false,scale),rays=grid.width*grid.height;
        if(levels.at(-1)?.rays===rays)levels.pop();
        levels.push({scale,rays});
      }
      return levels;
    }
    function traceGrid(m,size,quality,scale=budgetScale){
      const requested=state.density||160000;
      // The cold annulus keeps evolving after the camera stops. At the drag
      // minimum its narrow lensed images break up, especially on throttled
      // animation clocks. Respect lower user settings and trade cadence for
      // detail only on the settled view. The GPU fence bounds the backlog.
      const settledDisk=m.diskTemperature&&!state.interacting&&state.display==="intensity";
      const minimum=settledDisk?Math.min(requested,128000):16000;
      // For a native volume only the headroom above the drag floor is
      // adaptive. Scaling the global request first would saturate every tier.
      const tier=m.flow==="grmhd3d"?A.samplingTier(requested):null;
      const active=tier?minimum+(tier.volumeActive-minimum)*scale:Math.max(minimum,requested*scale);
      const paused=Math.min(requested*2,tier?.volumePaused??650000);
      const budget=verification.rayBudget??Math.min(quality?paused:Math.min(active,240000),size.width*size.height);
      const aspect=size.width/size.height,height=Math.max(32,Math.floor(Math.sqrt(budget/aspect)));
      return {width:Math.max(32,Math.floor(height*aspect)),height};
    }
    // A fresh trace launches at the current yaw. Progressive samples and edge
    // refinement extend that same image, so they reuse its launch yaw even when
    // the view has turned since (see draw()).
    function render(size,quality,grid,jitter=[0,0],refine=null,continuing=false){
      if(!refine&&!continuing)traceYaw=(state.yaw||0)+(state.drift||0);
      const started=performance.now(),m=sceneModel(),camera=observer(m,traceYaw);updateProfile(m);
      if(m.flow==="grmhd"&&loading)return false;
      const scalar=m.flow==="thermal"&&state.display==="intensity"&&!verification.forceFullThermal;
      const full=m.flow==="grmhd3d"&&simulation?volumeProgram:traceProgram;
      const p=scalar?scalarProgram:full,u=p.u;
      // Only a deferred sky allocates the extra escape-map attachment.
      if(!refine){skyDeferred=defersSky(m);metrics.skyDeferred=skyDeferred;}
      const {width,height}=grid;
      if(!refine)ensureTarget(width,height);
      const outWidth=refine?refine.width:width,outHeight=refine?refine.height:height;
      const output=refine?.liveTarget??(refine?ensureRefineTarget(outWidth,outHeight):target);
      gl.bindFramebuffer(gl.FRAMEBUFFER,output.fbo);gl.viewport(0,0,outWidth,outHeight);gl.useProgram(p.p);
      gl.uniform3fv(u.uOrigin,camera.position);gl.uniform4fv(u.uObserver,camera.u);gl.uniform4fv(u.uRight,camera.basis[0]);gl.uniform4fv(u.uUp,camera.basis[1]);gl.uniform4fv(u.uForward,camera.basis[2]);
      const lens=(Number.isFinite(state.flightLens)?Math.min(size.width,size.height)*.028*state.flightLens/camera.r:size.scale)*(camera.framingScale??1);
      traceLens=lens;
      if(skyDeferred&&!refine&&!continuing){
        // The time covector on the three screen axes and the past-pointing
        // observer determines every pixel's p_t. An axial turn preserves it.
        skyKillingEnergy=[...camera.basis.map(axis=>R.lower(axis,camera.g)[3]),-R.lower(camera.u,camera.g)[3]];
        skyCameraExtent=[size.width/(lens*camera.r),size.height/(lens*camera.r)];
        // Use the same 80 r_g reference framing as the thin-disk camera.
        const scales=[size.width/(80*lens),size.height/(80*lens),1];
        contextBasis=m.flow==="thermal"&&!m.diskOuterRadius&&camera.r>=80
          ?camera.basis.flatMap((axis,i)=>axis.slice(0,3).map(x=>x*scales[i]))
          :null;
      }
      // One output pixel spans 1/(lens*r) radians of view, so this converts the
      // drift's screen-space tolerance into an azimuth quantum. A fixed angle
      // instead would lurch by a large fraction of the viewport at wide framing.
      driftStep=DRIFT_RETRACE_PIXELS*(size.dpr||1)/(lens*Math.max(1e-6,camera.r));
      gl.uniform2f(u.uExtent,size.width/lens,size.height/lens);gl.uniform2f(u.uConstants,profile.constants.energy,profile.constants.angularMomentum);
      gl.uniform2f(u.uJitter,jitter[0]/width,jitter[1]/height);
      // The observation event's KS time shifts the retarded fluid time.  The
      // renderer never extrapolates beyond the newest complete solver snapshot.
      const observationTime=A.observationTime(state,m,camera),availableTime=metrics.latestSimulationTime??metrics.historyEndTime,simulationTime=m.recorded?Math.min(observationTime,availableTime):observationTime,rhoUnit=simulation?m.massRate/(simulation.metadata.accretionRateCode*m.rg*m.rg*A.constants.c)*.001:0;
      const sourceOuter=m.flow==="grmhd3d"&&simulation?simulation.metadata.outerRadius:m.outer;
      const values={uDistance:camera.r,uSpin:m.spin,uCharge:m.charge,uHorizon:m.horizon,uIsco:m.isco,uInner:profile.inner,uOuter:sourceOuter,uTime:simulationTime,uRg:m.rg*100,uDensityUnit:rhoUnit,uSpectrumReference:profile.reference,uTolerance:verification.tolerance??(quality?4e-5:1.5e-4),uChart:camera.chart,uRadialSpeed:profile.constants.radialSpeed,uElectronRatio:m.electronRatio||40,uMediumStep:verification.mediumStep??(quality?.45:1),uDiskCount:diskCount,uDiskSplit:profile.iscoIndex??0,uSkyRadius:m.skyRadius??150,uEmissionScale:verification.emissionEnabled===false?0:1,uFarStep:verification.farStep??.22,uInitialStep:verification.initialStep??(m.flow==="thermal"&&camera.r>m.outer?Math.max(.8,.1*(camera.r-m.outer)):.8)};
      for(const [name,value] of Object.entries(values))if(u[name]!=null)gl.uniform1f(u[name],value);
      gl.uniform1i(u.uFlow,m.flow==="vacuum"?0:m.recorded?(simulation?2:0):1);
      gl.uniform1i(u.uBand,["visible","xray","radio","bolometric"].indexOf(state.band));if(u.uPolarization!=null)gl.uniform1i(u.uPolarization,m.recorded||state.display!=="intensity"?1:0);
      const planar=m.flow==="grmhd3d"&&m.spin===0&&m.charge===0&&!verification.forceTransportODE;
      gl.uniform1i(u.uPlaneTransport,planar?1:0);metrics.screenTransport=planar?"schwarzschild-plane":"connection-ode";
      // Grazing rays through the cold disk and the tightly framed native
      // volume may need many small steps near the critical curve. Keep the
      // same tolerance, early termination and diagnostic status.
      const normalSteps=quality?2048:1200;
      const raySteps=m.diskTemperature||m.flow==="grmhd3d"||(m.orbit&&camera.r<m.horizon)?4096:normalSteps;
      const maxSteps=Math.min(4096,verification.maxSteps??raySteps);
      gl.uniform1i(u.uMaxSteps,maxSteps);gl.uniform1i(u.uHotspot,state.scene==="hotspot"?1:0);gl.uniform1i(u.uSkyEnabled,skyDeferred||showGalaxy()?1:0);
      if(u.uStarScale!=null)gl.uniform1f(u.uStarScale,m.starScale??.32);
      const structured=m.diskStructure&&(!m.diskTemperature||metrics.turbulenceStatus==="ready");
      gl.uniform1i(u.uDiskStructure,structured?1:0);gl.uniform1i(u.uResidualDisk,m.diskTemperature?1:0);
      gl.activeTexture(gl.TEXTURE10);gl.bindTexture(gl.TEXTURE_3D,turbulenceTexture);gl.uniform1i(u.uTurbulence,10);
      const metadata=simulation?.metadata;
      gl.uniform1i(u.uAzimuthalCount,metadata?.resolution[2]??1);gl.uniform1f(u.uRadialCount,metadata?.resolution[0]??64);gl.uniform1f(u.uPolarCount,metadata?.resolution[1]??64);
      gl.uniform1f(u.uPolarMinimum,metadata?.polarMinimum??0);gl.uniform1f(u.uPolarSpan,metadata?((metadata.polarMaximum??Math.PI)-(metadata.polarMinimum??0)):Math.PI);gl.uniform1f(u.uPhiMinimum,metadata?.phiMinimum??0);
      gl.uniform1f(u.uSigmaMax,P.sigmaMax[m.flow]??1);
      gl.uniform1f(u.uGasGamma,metadata?.adiabaticIndex??5/3);gl.uniform1f(u.uAtmosMinimum,metadata?.densityFloor?.constant??0);gl.uniform1f(u.uAtmosCoefficient,metadata?.densityFloor?.coefficient??1e-7);gl.uniform1f(u.uAtmosPower,metadata?.densityFloor?.power??-1.5);
      if(u.uTimes!=null){const frames=fluidFrameUniforms();if(metadata)gl.uniform2f(u.uGrid,metadata.radialStart,metadata.radialStep);else{frames.times[0]=0;frames.layers[0]=0;gl.uniform2f(u.uGrid,0,1);}gl.uniform1fv(u.uTimes,frames.times);if(u.uLayers)gl.uniform1iv(u.uLayers,frames.layers);gl.uniform1i(u.uFrameCount,frames.count);}
      sampler(p,"uDisk",0,diskTexture);sampler(p,"uSpectrum",1,spectrumTexture);sampler(p,"uBessel",2,besselTexture);sampler(p,"uTheta",3,thetaTexture);["uFluid","uVelocity","uMagnetic"].forEach((name,i)=>sampler(p,name,4+i,fluidTextures[i],true));
      // 0 writes the science buffers, 1 builds the settled image, and 2
      // overwrites only the capture strip of the current temporal target.
      const refinementMode=refine?.liveTarget?2:Number(Boolean(refine));
      if(u.uRefine!=null)gl.uniform1i(u.uRefine,refinementMode);if(u.uDeferSky!=null)gl.uniform1i(u.uDeferSky,skyDeferred?1:0);
      sampler(p,"uCoarseSky",9,refine&&skyDeferred?skyMapImage():diskTexture);
      // WebGL checks active samplers even when uRefine disables their branch.
      // Ordinary traces use a lookup texture so a previous refinement cannot
      // leave the coarse framebuffer sampling its own attachments.
      sampler(p,"uCoarseImage",7,refine?.history??(refine?baseImages()[0]:diskTexture));sampler(p,"uCoarseDiagnostic",8,refine?target.images[2]:diskTexture);
      if(refine){
        gl.uniform1f(u.uRimPhase,refine.history?phases[taaFrame%phases.length][0]:0);
        gl.uniform2f(u.uFineTexel,1/outWidth,1/outHeight);
        gl.uniform1f(u.uEdgeFloor,.004/traceGain);
      }
      // At 12x the camera is within two horizon radii. Long paths through
      // dense plasma can still time out at 64k, even in a single scissor.
      const nearRadio=m.flow==="grmhd"&&camera.r<2*m.horizon;
      const limit=refine?128000:STOKES_BAND/(nearRadio?4:1);
      if(quality&&p===traceProgram&&volumeBackpressure&&outWidth*outHeight>limit){
        if(!drawBand(outWidth,outHeight,limit,refine?progressiveKey:grid.key))return false;
        if(!refine)renderVersion++;
      }else if(refine){
        drawRays(p,outWidth,outHeight,maxSteps);
      }else{
        const query=startTiming();
        drawRays(p,outWidth,outHeight,maxSteps);
        renderVersion++;
        finishTiming(query,"trace",performance.now()-started);
      }
      if(refine){
        if(refine.liveTarget)metrics.liveRefineBuilds++;
        else{metrics.refineBuilds++;metrics.refineWidth=outWidth;metrics.refineHeight=outHeight;}
        return true;
      }
      // Freeze the gain with the completed observation. An advancing clock
      // must not brighten an earlier frame while its replacement is queued.
      traceGain=m.flow==="grmhd"&&state.display==="intensity"&&simulation?.exposure
        ?P.radioGain(simulation.exposure,state.scene,state.tilt,observationTime)
        :A.scenes[state.scene].displayGain??1;
      metrics.renderVersion=renderVersion;metrics.diagnosticCurrent=false;refineValid=false;
      metrics.geodesicBuilds++;metrics.traceWidth=width;metrics.traceHeight=height;metrics.raySamples=width*height;metrics.traceQuality=quality?"refined":"interactive";metrics.transferMode=scalar?"scalar-intensity":"full-stokes";metrics.geodesicStepper=verification.forceUnseededBS?"bs32-unseeded":"bs32-fsal";
      metrics.observerDistance=camera.r;metrics.initialObserverDistance=m.initialObserverDistance??80;metrics.computationalRadius=m.outer;metrics.skyRadius=m.skyRadius??150;metrics.observerKind=state.observer;metrics.horizonFade=0;metrics.fluid=m.flow;metrics.observationTime=m.recorded?observationTime:null;metrics.simulationTime=m.recorded?simulationTime:null;metrics.waitingForData=m.recorded&&observationTime>availableTime+1e-6;metrics.movieEnded=m.recorded&&["unavailable","failed","finite-3d"].includes(metrics.continuationStatus)&&observationTime>=availableTime;metrics.cameraProperTime=camera.properTime;
      // Production readback is PBO/fence based; tests use readback() below to
      // obtain all channels synchronously and update exact status counts.
      diagnosticRequested=true;
      return true;
    }
    // Long full-Stokes fragments can time out on Metal. Keep the viewport
    // fixed so every pixel has exactly the same ray as in a single draw.
    // Wait even for the last band before publishing or starting the edge pass.
    function drawBand(width,height,limit,key){
      const count=Math.ceil(width*height/limit);
      band??={key,index:0};
      if(band.index===count){band=null;return true;}
      const y=Math.floor(height*band.index/count);
      band.index++;
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0,y,width,Math.floor(height*band.index/count)-y);
      gl.drawArrays(gl.TRIANGLES,0,6);
      gl.disable(gl.SCISSOR_TEST);
      fenceBand();onNeedsFrame();
      return false;
    }
    function fenceBand(){
      bandFence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);gl.flush();
      bandSubmitted=performance.now();
    }
    function drawRays(p,width,height,maxSteps){
      if(p!==volumeProgram){
        gl.drawArrays(gl.TRIANGLES,0,6);
        return;
      }
      // On Metal, a tile full of long 3D fragment integrations can time out
      // and retain the previous image. Run the same kernel once per vertex
      // in balanced batches, leaving only attachment writes to the fragment.
      const count=width*height,batch=Math.ceil(count/Math.ceil(count/VOLUME_BATCH));
      gl.uniform2i(p.u.uResolution,width,height);
      for(let first=0;first<count;first+=batch){
        const vertices=Math.min(batch,count-first);
        let read=0,offset=0;
        // Only intermediate passes capture state. Unbind the destination
        // before it becomes the next input. No CPU readback is needed.
        gl.enable(gl.RASTERIZER_DISCARD);
        for(;offset+VOLUME_STEPS<maxSteps;offset+=VOLUME_STEPS){
          gl.bindVertexArray(rayBuffers[read].vao);
          gl.uniform3i(p.u.uSegment,first,offset,offset+VOLUME_STEPS);
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER,0,rayBuffers[1-read].buffer);
          gl.beginTransformFeedback(gl.POINTS);
          gl.drawArrays(gl.POINTS,0,vertices);
          gl.endTransformFeedback();
          gl.bindBufferBase(gl.TRANSFORM_FEEDBACK_BUFFER,0,null);
          read=1-read;
          gl.flush();
        }
        gl.disable(gl.RASTERIZER_DISCARD);
        gl.bindVertexArray(rayBuffers[read].vao);
        gl.uniform3i(p.u.uSegment,first,offset,maxSteps);
        gl.drawArrays(gl.POINTS,0,vertices);
        gl.flush();
      }
      gl.bindVertexArray(null);
    }
    function draw(size,seconds=0){
      if(disposed||document.hidden)return;
      if(bandFence){
        const status=gl.clientWaitSync(bandFence,0,0);
        if(status===gl.TIMEOUT_EXPIRED){
          // WebKit can keep returning TIMEOUT for the first fence after a
          // zoom. A later fence covers the same draw in command order. Never
          // advance on a timeout or submit the band a second time.
          if(performance.now()-bandSubmitted>1000){gl.deleteSync(bandFence);fenceBand();}
          onNeedsFrame();return;
        }
        gl.deleteSync(bandFence);bandFence=null;
        if(status===gl.WAIT_FAILED)band=null;
      }
      const currentModel=sceneModel();
      updateVolumeLifetime(currentModel.flow);
      if(currentModel.diskTemperature&&metrics.turbulenceStatus==="idle")requestTurbulence();
      // Retain the stricter one-frame bound for volume playback. Paused
      // sampling has its own finite schedule and never waits on this queue.
      const volume=Boolean(currentModel.flow==="grmhd3d"||currentModel.diskTemperature);
      const limitQueue=volumeBackpressure&&!state.paused;
      if(frames.length)finishFrames(performance.now());
      if(limitQueue&&frames.length>=(volume?1:2)){frameWaiting=true;return;}
      frameCounter++;const started=performance.now(),duration=lastWall===null?0:started-lastWall;lastWall=started;
      if(currentModel.flow==="grmhd"&&simulation&&continuation){
        const solverActive=!state.paused&&!document.hidden;
        continuation.setActive(solverActive);
        if(solverActive){const eventTime=350+state.time*8+observer(currentModel).coordinateTime;continuation.advanceTo(eventTime+40);}
      } else continuation?.setActive(false);
      // Idle drift advances the camera azimuth continuously, so the retrace gate
      // quantizes it to driftStep (about DRIFT_RETRACE_PIXELS output pixels) rather
      // than to a fixed angle. View changes coarser than that still retrace exactly.
      // A stationary axisymmetric scene (structureless thermal disk or vacuum)
      // is invariant under rotation about the spin axis: the observer, its
      // tetrad and every ray at yaw+d are the yaw rays rotated by d about z in
      // Kerr-Schild Cartesian coordinates. The image is unchanged except for
      // the sky, so a turn only rotates the deferred escape map in the composite
      // (quantized to one output pixel) instead of retracing.
      const evolving=currentModel.recorded||state.scene==="hotspot"||Boolean(currentModel.diskStructure);
      // Keep the escape map when the backdrop is hidden so toggling it can
      // reuse settled rays. Only an in-loop sky changes the transfer input.
      const separateSky=defersSky(currentModel);
      skyLit=separateSky&&showGalaxy();
      metrics.skyLit=skyLit;
      const turnable=!evolving&&separateSky,yaw=(state.yaw||0)+(state.drift||0);
      // Volume preset requests can share a tier, or even the same grid
      // across tiers on a small viewport. Key those by the final grid below.
      const density=currentModel.flow==="grmhd3d"?0:state.density;
      const azimuth=turnable?"turn":Math.round(yaw/Math.max(1e-9,driftStep)),key=[state.scene,state.model,state.spin,state.charge,state.tilt,state.viewZoom,state.flightRadius,state.flightLens,state.flightStartRadius,azimuth,state.band,state.observer,state.look,state.display,!separateSky&&showGalaxy(),density,size.width,size.height,size.scale].join(":");
      const changed=key!==geometryKey,active=Boolean(state.interacting||(evolving&&!state.paused));
      if(changed&&!band){refinementDue=Boolean(state.paused&&!state.interacting);clearTimeout(timer);if(!active&&!state.paused)timer=setTimeout(()=>{refinementDue=true;onNeedsFrame();},180);}
      // Settling a drag, pausing playback and switching the budget can change
      // required quality without changing camera geometry. Compare quality to
      // the quality actually rendered, never an anticipated refinement flag.
      if((lastInteractive&&!state.interacting)||(lastActive&&!active))refinementDue=true;
      lastInteractive=Boolean(state.interacting);lastActive=active;
      const useGlow=state.display==="intensity"||state.display==="linear";
      adaptBudget(currentModel,size,active,duration,started);
      let quality=Boolean(!state.interacting&&(state.paused||(!active&&refinementDue)));
      // A refined trace stays valid while the view only turns, so a yaw drag
      // keeps the settled disk instead of dropping to the interactive budget.
      const kept=!band&&turnable&&!changed&&Boolean(target)&&refined&&!quality;if(kept)quality=true;
      const temporal=enhanced&&!quality&&active&&state.display==="intensity"&&!verification.sampleJitter;
      const portrait=enhanced&&state.display==="intensity"&&state.band===currentModel.band;
      const diskStyle=portrait?diskStyles[state.scene]:undefined;
      const goal=progressiveEnabled&&quality&&state.paused&&!state.interacting&&state.display!=="accuracy"?progressiveLimit:1;
      const grid=traceGrid(currentModel,size,quality);
      const sampleKey=[key,quality,goal,evolving?state.time:0,grid.width,grid.height].join(":");
      // A partial write can also invalidate a previously cached view if
      // the camera moves away and back before that write has finished.
      grid.key=sampleKey;
      const interrupted=band&&band.key!==sampleKey;
      if(interrupted){band=null;geometryKey="";}
      const retrace=!kept&&(interrupted||changed||(evolving&&lastTime!==state.time)||quality!==refined||!target||sampleKey!==progressiveKey);
      if(retrace){
        progressiveSamples=0;metrics.progressiveRaySamples=0;
        const jitter=goal>1?STATIC_JITTER[0]:temporal?phases[taaFrame++%phases.length]:(verification.sampleJitter||[0,0]);
        if(!render(size,quality,grid,jitter))return;
        geometryKey=key;traceJitter=jitter;
        if(temporal){
          // Keep reconstruction and live edges separate in diagnostics.
          const begin=performance.now(),query=startTiming();
          const history=resolveTemporal(size,!changed);
          const liveTarget=taaTargets[taaIndex];
          // At full portrait strength the traced light still drives the gas
          // and bloom, but the narrow ridge comes from the analytic pixel
          // footprint. Keep the extra rays for direct views and the handoff.
          const analyticRim=diskStyle===diskStyles.afterglow&&metrics.observerDistance>=FULL_PORTRAIT_DISTANCE;
          if(currentModel.diskTemperature&&!analyticRim&&!verification.skipRefine&&liveTarget.width>target.width*1.2){
            render(size,false,grid,jitter,{width:liveTarget.width,height:liveTarget.height,liveTarget,history});
          }
          finishTiming(query,"reconstruction",performance.now()-begin);
        }else taaValid=false;
        progressiveKey=sampleKey;metrics.progressiveTarget=goal;
        if(goal>1)accumulateSample();progressiveSamples=1;
        lastTime=state.time;refined=quality;
      }else if(!kept&&goal>1&&progressiveSamples<goal){
        const jitter=STATIC_JITTER[progressiveSamples];
        if(!render(size,quality,grid,jitter,null,true))return;
        traceJitter=jitter;accumulateSample();progressiveSamples++;
      }
      metrics.progressiveSamples=progressiveSamples;metrics.progressiveRaySamples=progressiveSamples*metrics.raySamples;
      if(!kept&&goal>1&&progressiveSamples<goal)onNeedsFrame();
      const previousTurn=skyTurn,pixel=Math.max(1e-9,driftStep/DRIFT_RETRACE_PIXELS);skyTurn=turnable&&skyLit?Math.round((yaw-traceYaw)/pixel)*pixel:0;
      if(skyTurn!==previousTurn&&!retrace)metrics.turnReuses++;metrics.skyTurn=skyTurn;
      if(enhanced&&quality&&(goal===1||progressiveSamples===goal)&&!refineValid&&state.display==="intensity"&&!verification.skipRefine)refineEdges(size,quality);
      // Finish static sampling before reading diagnostics. Active playback reads
      // at a bounded cadence; its counters always retain the originating version.
      if(goal===1||progressiveSamples===goal)queueDiagnostic(quality);
      // A horizontal drag reuses the refined disk, but the moving star field
      // still has an interactive pixel budget. At release rebuild the sky and
      // its bloom even when the final azimuth matches the last drag event.
      const fullSizeSky=skyLit&&refined&&!state.interacting;
      const extended=currentModel.flow==="thermal"&&!currentModel.diskOuterRadius;
      const distance=metrics.observerDistance;
      const applyPortrait=diskStyle!==undefined&&(!currentModel.recorded||simulation)&&!(currentModel.orbit&&observer(currentModel,traceYaw).look==="outward");
      // For extended disks the visible gap is narrower than the critical
      // curve. Cross over while the traced gap is still growing, over two
      // octaves of observer distance (384 -> 96 rg). Finite disks and the
      // orbiting camera keep their own close approaches.
      let fade=(distance-22)/(FULL_PORTRAIT_DISTANCE-22);
      if(extended)fade=Math.log2(distance/96)/2;
      else if(currentModel.orbit)fade=(distance/currentModel.initialObserverDistance-.44)/.35;
      const strength=applyPortrait?R.clamp(fade,0,1):0;
      // Animated optical filaments turn on the display grid. A steady disk
      // still reuses its full geodesic, sky and glow caches during playback.
      const movingDisk=extended&&strength>0;
      const nextDisplayKey=[renderVersion,skyLit,skyTurn,fullSizeSky&&size.width*size.height>1e6,state.exposure,state.band,state.display,size.width,size.height,movingDisk?state.time:0,movingDisk?yaw:0].join(":");
      metrics.frameMs=ema;metrics.budgetScale=budgetScale;
      if(nextDisplayKey===displayKey)return;
      // Both resolutions share the same disk sampling path. Scaling the sky
      // on a horizontal drag must never resample or quantize the disk rim.
      const images=displayImages(),stars=skyLit?renderSky(size,fullSizeSky):null;
      const backdrop=opticalBackdrop();
      // Signed Stokes V and categorical diagnostics replace the intensity
      // colour completely. They need a valid sampler, but no bloom pyramid.
      if(useGlow)updateGlow(size,images[0],backdrop?null:stars);
      // Changing the drawing buffer clears it. A settled trace can span many
      // frames, so keep the last image until its replacement is composited.
      if(canvas.width!==size.width)canvas.width=size.width;
      if(canvas.height!==size.height)canvas.height=size.height;
      const compositeStarted=performance.now();gl.bindFramebuffer(gl.FRAMEBUFFER,null);gl.viewport(0,0,size.width,size.height);gl.useProgram(displayProgram.p);
      sampler(displayProgram,"uImage",0,images[0]);sampler(displayProgram,"uStokes",1,images[1]);sampler(displayProgram,"uDiagnostic",2,target.images[2]);sampler(displayProgram,"uGlow",3,useGlow?glowImage():diskTexture);
      gl.uniform1f(displayProgram.u.uEdgeRadius,taaValid||refineValid?1.35:0);
      if(stars)sampler(displayProgram,"uStars",4,stars);else gl.uniform1i(displayProgram.u.uStars,0);
      gl.uniform1i(displayProgram.u.uAddStars,stars?1+Number(backdrop):0);
      gl.uniform1f(displayProgram.u.uSkyExposure,state.exposure||1);
      gl.uniform1f(displayProgram.u.uPortrait,strength);
      if(strength>0){
        const u=displayProgram.u,roll=(currentModel.roll||0)*Math.PI/180,shadow=projectedShadow(currentModel);
        const launchYaw=extended?yaw:traceYaw,camera=observer(currentModel,launchYaw);
        const elevation=camera.position[2]/camera.r;
        let diskScale=1;
        if(extended){
          // Fit the drawn rim to the foreground-obscured opening. Its
          // apparent centre shifts most at grazing incidence. Use the lens
          // at launch on a journey, where the zoom readout tracks radius.
          const zoom=Number.isFinite(state.flightLens)?state.flightLens/distance:state.viewZoom;
          const approach=R.clamp((zoom-1)/2.5,0,1);
          diskScale=.75*(1+(1-approach)**2);
          shadow.offset*=1-2*approach**2*(1-Math.abs(elevation));
        }
        gl.uniform1i(u.uDiskStyle,diskStyle);
        // The traced source can be cropped, never stretched past its edges.
        gl.uniform1f(u.uDiskScale,Math.max(1,diskScale));
        gl.uniform1f(u.uSpin,currentModel.spin);
        gl.uniform1f(u.uCharge,currentModel.charge);
        gl.uniform1f(u.uShadowRadius,diskScale*traceLens*shadow.radius);
        gl.uniform2f(u.uShadowShape,shadow.offset,shadow.aspect);
        gl.uniform2f(u.uRoll,Math.cos(roll),Math.sin(roll));
        gl.uniform1f(u.uElevation,elevation);
        gl.uniform1f(u.uAzimuth,launchYaw+camera.orbit);
        // The orbiting observer looks ahead. Project the incoming radial
        // direction in its local screen so the artwork follows the hole.
        if(currentModel.orbit){
          const ray=[...camera.position.map(x=>-x/camera.r),-1];
          const axis=camera.basis.map(v=>R.metricDot(v,ray,camera.g));
          const focal=traceLens*camera.r/axis[2];
          gl.uniform2f(u.uShadowOrigin,axis[0]*focal,axis[1]*focal);
        }else gl.uniform2f(u.uShadowOrigin,0,0);
        const focal=traceLens*Math.min(camera.r,80);
        const scales=[size.width/focal,size.height/focal,1];
        gl.uniformMatrix3fv(u.uDustBasis,false,camera.basis.flatMap((axis,i)=>axis.slice(0,3).map(x=>x*scales[i])));
        gl.uniform1f(u.uDiskClock,state.time);
      }
      // Exposure only composites existing float buffers and never rebuilds the
      // model, disk/spectrum table, observer or geodesics.
      gl.uniform2f(displayProgram.u.uOutput,size.width,size.height);gl.uniform1i(displayProgram.u.uDither,enhanced?1:0);gl.uniform1f(displayProgram.u.uExposure,(state.exposure||1)*traceGain);
      gl.uniform1i(displayProgram.u.uBand,["visible","xray","radio","bolometric"].indexOf(state.band));gl.uniform1i(displayProgram.u.uDisplay,["intensity","linear","circular","accuracy"].indexOf(state.display));const query=startTiming();gl.drawArrays(gl.TRIANGLES,0,6);finishTiming(query,"composite",performance.now()-compositeStarted);
      if(verification.disableTimers)timing("endToEnd",performance.now()-started,"cpu-submission",renderVersion,frameCounter);
      if(limitQueue||!verification.disableTimers){
        const fence=gl.fenceSync(gl.SYNC_GPU_COMMANDS_COMPLETE,0);
        if(fence){
          const samples=!verification.disableTimers&&retrace&&!quality?budget?.samples:null;
          frames.push({fence,start:started,version:renderVersion,frame:frameCounter,samples,volume:limitQueue&&volume});
          metrics.framesInFlight=frames.length;
          if(limitQueue&&volume)metrics.volumeGpuBusy=true;
          if(!gpuPollTimer)gpuPollTimer=setTimeout(pollGpuJobs,4);
          gl.flush();
        }
      }
      displayKey=nextDisplayKey;metrics.displayGain=traceGain;metrics.radianceReference=profile.reference;metrics.frames++;metrics.composites++;
    }
    function resetSimulation(){
      budget=null;
      updateVolumeLifetime(A.scenes[state.scene].flow);
      dynamicFrames.clear();invalidateFluidFrameCache();geometryKey="";metrics.latestSimulationTime=metrics.historyEndTime;metrics.solverProgressTime=metrics.historyEndTime;metrics.observationTime=null;metrics.simulationTime=null;metrics.historyMissing=false;metrics.waitingForData=false;
      if(metrics.dataStatus==="error")profileKey="";
      continuation?.reset();onNeedsFrame();
    }
    function setSolverActive(value){
      if(document.hidden){budget=null;lastWall=null;}
      continuation?.setActive(Boolean(value));
    }
    function dispose(){if(disposed)return;disposed=true;releaseVolume();if(bandFence)gl.deleteSync(bandFence);bandFence=null;band=null;clearTimeout(timer);clearTimeout(gpuPollTimer);clearTimeout(diagnosticTimer);frames.forEach(deleteJob);frames.length=0;continuation?.destroy();gpuJobs.forEach(deleteJob);gpuJobs.length=0;discardTarget();glowLevels.forEach(level=>{deleteTarget(level.down);deleteTarget(level.up);});glowLevels=[];Object.values(skyTargets).forEach(deleteTarget);skyTargets={};textures.forEach(t=>gl.deleteTexture(t));textures.clear();metrics.registeredTextures=0;resources.reverse().forEach(f=>f());}
    return {kind:"webgl",physical:true,metrics,count:()=>metrics.raySamples,draw,resetSimulation,setSolverActive,refine(){refinementDue=true;onNeedsFrame();},recomposite(){displayKey="";},dispose,
      // Full synchronous test readback intentionally waits for GPU completion;
      // production diagnostics above never issue a blocking typed-array read.
      // Raw readback remains a single-ray scientific oracle. Display readback
      // optionally returns linear averaged Stokes/radiance, with unaveraged
      // diagnostic codes from the latest completed sample in either case.
      // While the sky is deferred, radiance holds no starlight; sky then carries
      // the escape map (direction x g x weight, weight), averaged like radiance.
      readback({display=false}={}){if(!target)return null;gl.bindBuffer(gl.PIXEL_PACK_BUFFER,null);const averaged=display&&accumulated();
        const read=(source,attachment)=>{gl.bindFramebuffer(gl.FRAMEBUFFER,source.fbo);const data=new Float32Array(target.width*target.height*4);gl.readBuffer(gl.COLOR_ATTACHMENT0+attachment);gl.readPixels(0,0,target.width,target.height,gl.RGBA,gl.FLOAT,data);return data;};
        const outputs=[0,1,2].map(i=>averaged&&i<2?read(accumulationTargets[accumulationIndex],i):read(target,i)),sky=skyDeferred?(averaged?read(accumulationTargets[accumulationIndex],2):read(target,3)):null;
        gl.readBuffer(gl.COLOR_ATTACHMENT0);gl.bindFramebuffer(gl.FRAMEBUFFER,null);diagnosticMetrics(outputs[2],renderVersion,state.time);return {width:target.width,height:target.height,renderVersion,samples:averaged?progressiveSamples:1,radiance:outputs[0],stokes:outputs[1],diagnostic:outputs[2],skyDeferred,sky};}};
  }
  // Submit the shaders and return a check that never blocks. Browsers without
  // parallel compilation get null and let create() wait for the driver.
  const precompile=canvas=>create({canvas},true);
  globalThis.BlackHolePhysicalRenderer=Object.freeze({create,precompile});
})();
