import {volumeNoiseWgsl} from '../../src/renderer/wgsl/chunks/volumeNoise.wgsl';
import {gradientNoise, volumeFbm, noiseVectors, noiseMask} from '../fixtures/volumeNoiseReference';

/** Execute fixed vectors in WGSL and the CPU reference. */
export async function checkVolumeNoiseValues() {
  const vectors=noiseVectors.flatMap(p=>[1,4,6].flatMap(o=>[0,.5,1,2].map(warp=>({p,o,warp,coverage:.6,softness:.4}))))
    .concat([[-.125,-.25,.375],...noiseVectors].flatMap(p=>[0,.5,1].map(warp=>({p,o:4,warp,coverage:.5,softness:1e-9})))), count=vectors.length;
  const expected=vectors.flatMap(({p,o,warp,coverage,softness})=>[gradientNoise(p),volumeFbm(p,o),noiseMask(p,[4,4,4],[.125,.25,-.375],coverage,softness,o,warp),1]);
  const values = await runVolumeShader(count, volumeNoiseWgsl+`
@group(0) @binding(0) var<storage,read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id:vec3u){
let p=array<vec3f,${count}>(${vectors.map(v=>`vec3f(${v.p.map(x=>x.toFixed(8)).join(',')})`).join(',')});
let o=array<i32,${count}>(${vectors.map(v=>v.o).join(',')});
let warp=array<f32,${count}>(${vectors.map(v=>v.warp.toFixed(1)).join(',')});
let coverage=array<f32,${count}>(${vectors.map(v=>v.coverage).join(',')});
let softness=array<f32,${count}>(${vectors.map(v=>v.softness).join(',')});
output[id.x]=vec4f(volumeGradientNoise(p[id.x]),volumeFbm(p[id.x],o[id.x]),volumeNoiseMask(p[id.x],vec4f(4,4,4,f32(o[id.x])),vec4f(.125,.25,-.375,coverage[id.x]),softness[id.x],warp[id.x]),1);}`);
  const maxError=Math.max(...values.map((v,i)=>Math.abs(v-expected[i])));
  if(!values.every(Number.isFinite))throw Error('non-finite noise value');
  for(let i=0;i<count;i++)if(vectors[i].softness===1e-9&&![0,1].includes(values[i*4+2]))throw Error('non-binary tiny-softness mask');
  // The CPU fBm uses double arithmetic; float32 threshold edges add rounding.
  if(maxError>1e-6)throw Error(`noise error ${maxError}`);
  return {maxError,vectors,values:Array.from(values),expected};
}

/** One float RGBA per invocation. */
export async function runVolumeShader(count: number, code: string) {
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
