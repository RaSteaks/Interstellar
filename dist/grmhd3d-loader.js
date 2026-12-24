"use strict";

// Transfer actual native-solver snapshots and their interpolation-safe velocity
// representation. Progress counts bytes that have arrived.
self.onmessage=async event=>{
  try{
    importScripts(event.data.moduleUrl);
    const data=await BlackHolePlasma.readSimulationRecords("grmhd3d",event.data.metadata,undefined,progress=>self.postMessage({progress}));
    const fields=BlackHolePlasma.simulationFields(data.records,data.metadata);
    self.postMessage({metadata:data.metadata,fields},fields.map(field=>field.buffer));
  }catch(error){
    self.postMessage({error:error instanceof Error?error.message:String(error)});
  }
};
