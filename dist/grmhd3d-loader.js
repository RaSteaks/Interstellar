"use strict";

// Verify, decode and transfer the native-solver snapshots as GPU-ready arrays.
// Progress counts bytes that have arrived.
self.onmessage=async event=>{
  try{
    importScripts(event.data.moduleUrl);
    const data=await BlackHolePlasma.readSimulationRecords("grmhd3d",event.data.metadata,undefined,progress=>self.postMessage({progress}));
    self.postMessage(data,data.fields.map(field=>field.buffer));
  }catch(error){
    self.postMessage({error:error instanceof Error?error.message:String(error)});
  }
};
