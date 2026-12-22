// Exercise both detail filters with deterministic display endpoints.
// Use the real capture shader with empty geometry. Only RGB is used by F2.
import {TemporalAdaptiveF2GPU} from '../../src/renderer/WGPUTemporalAdaptiveF2';
import {createCaptureStability} from '../../src/renderer/temporalStabilityShader';
import {verticalF2, horizontalF2} from '../../src/renderer/temporalF2';

async function fixture(device, width, height) {
  const size = width * height * 16;
  const buffer = (usage, bytes = size) => device.createBuffer({size:bytes,usage});
  const texture = (format, layers = 1) => device.createTexture({size:[width,height,layers], format,
    usage:GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING}).createView();
  const io = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
  const a = buffer(io), b = buffer(io | GPUBufferUsage.COPY_SRC), temp = buffer(io);
  const params = buffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,16);
  const crop = buffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,16);
  device.queue.writeBuffer(params,0,new Uint32Array([width,height,0,0]));
  device.queue.writeBuffer(crop,0,new Uint32Array([width,height,0,width]));
  const colors = texture('rgba16float'), low = texture('rgba16float');
  const capture = [params,a,texture('rgba16float',2),texture('rgba32uint',2),buffer(io,8),
    colors,low,texture('rgba32uint')];
  const read = buffer(GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ,size);
  const passes = [];
  for (const [code,resources] of [[createCaptureStability(true),capture],
    [verticalF2,[crop,b,temp,colors,low]],[horizontalF2,[crop,temp,b]]]) {
    const module = device.createShaderModule({code});
    const pipeline = await device.createComputePipelineAsync({layout:'auto',compute:{module,entryPoint:'main'}});
    const group = device.createBindGroup({layout:pipeline.getBindGroupLayout(0),
      entries:resources.map((r,binding) => ({binding,resource:r instanceof GPUBuffer ? {buffer:r} : r}))});
    passes.push([pipeline,group]);
  }
  const run = async (short,long) => {
    device.queue.writeBuffer(a,0,short);
    device.queue.writeBuffer(b,0,long);
    const encoder = device.createCommandEncoder();
    for (const [pipeline,group] of passes) {
      const pass = encoder.beginComputePass();
      pass.setPipeline(pipeline);
      pass.setBindGroup(0,group);
      pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));
      pass.end();
    }
    encoder.copyBufferToBuffer(b,0,read,0,size);
    device.queue.submit([encoder.finish()]);
    await read.mapAsync(GPUMapMode.READ);
    try {
      const result = new Float32Array(read.getMappedRange(),0,size/4);
      if (!result.every((c,i) => i%4 === 3 ? c === long[i] : Number.isInteger(c) && c >= 0 && c <= 255))
        throw Error('Invalid code or changed alpha');
      return Uint8Array.from(result);
    } finally {read.unmap();}
  };
  // Repeat a textured short window over a flat B. Isolated epochs must
  // resolve to B. Two adjacent textured frames should recover detail even
  // though neither has a second neighbor, including the final flush.
  run.checkAdaptive = async () => {
    const adaptive = await TemporalAdaptiveF2GPU.create({device, bytes:size}, [buffer(io),buffer(io),buffer(io),buffer(io)]);
    const region = [width,height,0,width];
    const other = buffer(io | GPUBufferUsage.COPY_SRC);
    const base = new Float32Array(size/4).fill(31);
    const detail = base.map((_,i) => i%4 === 3 ? 255 : ((Math.imul((i>>2)+1,2654435761)>>>24)&127));
    for (let i=3;i<base.length;i+=4) base[i]=73;
    const check = async (out, expected, recover = false) => {
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(out,0,read,0,size);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      try {
        const result = new Float32Array(read.getMappedRange(),0,size/4);
        if (!result.every((v,i) => i%4 === 3 ? v === expected[i] : Number.isInteger(v) && v>=0 && v<=255))
          throw Error('Adaptive alpha or code range');
        if (result.every((v,i) => v===expected[i]) === recover) throw Error('Adaptive epoch or residual');
        return result.slice();
      } finally {read.unmap();}
    };
    const push = (short, long, epoch, previous, current) => {
      device.queue.writeBuffer(a,0,short);
      device.queue.writeBuffer(current,0,long);
      const encoder = device.createCommandEncoder();
      const pass = encoder.beginComputePass();
      pass.setPipeline(passes[0][0]);
      pass.setBindGroup(0,passes[0][1]);
      pass.dispatchWorkgroups(Math.ceil(width/8),Math.ceil(height/8));
      pass.end();
      device.queue.submit([encoder.finish()]);
      adaptive.push(temp,previous,current,epoch,region,colors,low);
    };
    try {
      push(detail,detail,0,undefined,b);
      push(new Float32Array(detail.length).fill(198),base,1,b,other);
      await check(b,detail);
      push(detail,base,2,other,b);
      await check(other,base);
      push(detail,base,3,b,other);
      await check(b,base);
      push(detail,base,3,other,b);
      const recovered = await check(other,base,width>1);
      adaptive.flush(temp,b);
      await check(b,recovered);
    } finally {adaptive.dispose(); other.destroy();}
  };
  return run;
}

window.runBenchmark = async () => {
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter || adapter.info.isFallbackAdapter) throw Error('Hardware WebGPU required');
  const device = await adapter.requestDevice();
  device.pushErrorScope('validation');
  try {
    for (const [w,h] of [[1,1],[3,5],[37,19]]) {
      const run = await fixture(device,w,h);
      const a = Float32Array.from({length:w*h*4},(_,i) => (i*197)%256);
      const b = a.map((v,i) => i%4 === 3 ? 73 : v);
      await run.checkAdaptive();
      const same = await run(a,b);
      if (!same.every((v,i) => v === b[i])) throw Error('Identity');
      const flat = await run(a.fill(21),b.fill(233));
      if (!flat.every(v => v === 233)) throw Error('Constant');
      for (let i=0; i<w*h; i++) {
        const x = i%w, y = Math.floor(i/w);
        a.set([x < w/2 ? 0 : 255, x === 0 ? 255 : 0, 127.499,255],4*i);
        b.set([x < w/2 ? 35 : 255, y === 0 ? 255 : 0, 127.501,33],4*i);
      }
      const edge = await run(a,b);
      if (!(await fetch('/evidence/'+w+'x'+h+'.rgba',{method:'POST',body:edge})).ok) throw Error('Save failed');
    }
    const error = await device.popErrorScope();
    if (error) throw Error(error.message);
    return {gpu:adapter.info.vendor};
  } finally {device.destroy();}
};
