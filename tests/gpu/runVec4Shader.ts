/** One float RGBA per invocation. */
export async function runVec4Shader(count: number, code: string) {
  let values: Float32Array;
  const adapter=await navigator.gpu.requestAdapter();if(!adapter)throw Error('No GPU');
  const device=await adapter.requestDevice();const errors:string[]=[];
  device.addEventListener('uncapturederror',e=>errors.push((e as GPUUncapturedErrorEvent).error.message));
  try {
    const module=device.createShaderModule({code});const info=await module.getCompilationInfo();
    if(info.messages.some(m=>m.type==='error'))throw Error(info.messages.map(m => `${m.lineNum}: ${m.message}`).join('\n'));
    const pipeline=await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}});
    const output=device.createBuffer({size:count*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC});
    const readback=device.createBuffer({size:count*16,usage:GPUBufferUsage.COPY_DST|GPUBufferUsage.MAP_READ});
    const encoder=device.createCommandEncoder(),pass=encoder.beginComputePass();pass.setPipeline(pipeline);
    pass.setBindGroup(0,device.createBindGroup({layout:pipeline.getBindGroupLayout(0),entries:[{binding:0,resource:{buffer:output}}]}));
    pass.dispatchWorkgroups(count);pass.end();encoder.copyBufferToBuffer(output,0,readback,0,count*16);device.queue.submit([encoder.finish()]);
    await readback.mapAsync(GPUMapMode.READ);values=new Float32Array(readback.getMappedRange().slice(0));
    readback.unmap();output.destroy();readback.destroy();if(errors.length)throw Error(errors.join('\n'));
  } finally {device.destroy();}
  return values;
}
