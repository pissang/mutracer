import {createCaptureStability, createGatherStability} from '../../src/renderer/temporalStabilityShader';
import {tapBytes} from '../../src/temporal/stability';

// A stationary plane with one case per column. Two brighter neighbors straddle
// the ring wrap. All taps have the same geometry and a valid brightness match.
export async function checkReflectionStability(device: GPUDevice) {
  const width = 8, layers = 5, bytes = width * 16;
  const resources: (GPUTexture | GPUBuffer)[] = [];
  const buffer = (size: number, usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST) => {
    const b = device.createBuffer({size, usage});
    resources.push(b);
    return b;
  };
  const texture = (format: GPUTextureFormat, data?: Uint32Array) => {
    const size = {width, height: 1, depthOrArrayLayers: layers};
    const usage = GPUTextureUsage.TEXTURE_BINDING | (data ? GPUTextureUsage.COPY_DST : GPUTextureUsage.STORAGE_BINDING);
    const t = device.createTexture({size, format, usage});
    resources.push(t);
    if (data) device.queue.writeTexture({texture: t}, data, {bytesPerRow: data.byteLength/layers, rowsPerImage: 1}, size);
    return t;
  };
  const compile = (code: string) => device.createComputePipelineAsync({layout: 'auto',
    compute: {module: device.createShaderModule({code}), entryPoint: 'main'}});
  const dispatch = (pipeline: GPUComputePipeline, args: (GPUBuffer | GPUTextureView | GPUSampler)[]) => {
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
      entries: args.map((v, binding) => ({binding, resource: v instanceof GPUBuffer ? {buffer: v} : v}))}));
    pass.dispatchWorkgroups(1);
    pass.end();
    device.queue.submit([encoder.finish()]);
  };
  try {
    const capture = await compile(createCaptureStability(false, true));
    const gather = await compile(createGatherStability(true, true));
    const params = buffer(16, GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST);
    const image = buffer(bytes), revisions = buffer(8), cameras = buffer(layers * 80), taps = buffer(layers * tapBytes);
    device.queue.writeBuffer(revisions, 0, new Uint32Array([1, 1]));
    const colors = texture('rgba16float'), low = texture('rgba16float'), keys = texture('rgba32uint');
    const ids = new Uint32Array(layers * width * 4).fill(1);
    const motion = new Uint32Array(layers * width * 2), endpoints = new Uint32Array(ids.length);
    const slots = [4, 0, 1];
    for (const slot of slots) {
      device.queue.writeBuffer(cameras, slot * 80 + 64, new Float32Array([500]));
      for (let x = 0; x < width; x++) {
        const i = slot * width + x;
        // Packed half-float X motion: one pixel, a quarter pixel or invalid.
        const one = 0x3c00;
        motion.set([x === 3 ? one : 0, 3], i*2);
        const dx = [0, slot === 4 ? one : 0, slot === 4 ? 0 : one, one, 0x3400, one, 0x7bff, 0][x];
        endpoints.set([1, 1, dx, 1 | ((x === 5 ? 64 : 0) << 16)], i*4);
        if (x === 7 && slot !== 4) ids[i*4+3] = 2;
      }
    }
    const surface = texture('rgba16float', new Uint32Array(width*layers*2).fill(0x3c003c00));
    const id = texture('rgba32uint', ids), motions = texture('rg32uint', motion), records = texture('rgba32uint', endpoints);
    for (const [index, slot] of slots.entries()) {
      const layer = {dimension: '2d' as const, baseArrayLayer: slot, arrayLayerCount: 1};
      device.queue.writeBuffer(params, 0, new Uint32Array([width, 1, slot, 1]));
      device.queue.writeBuffer(image, 0, new Float32Array(width*4).fill(index ? 112 : 100));
      dispatch(capture, [params, image, surface.createView(), id.createView(), revisions,
        colors.createView(layer), low.createView(layer), keys.createView(layer), motions.createView(), records.createView(), cameras]);
      device.queue.writeBuffer(taps, index*tapBytes, new Float32Array([
        1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1, slot,3,1,0]));
    }
    const result = buffer(bytes, GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC);
    const read = buffer(bytes, GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    async function reconstruct(mode: number) {
      device.queue.writeBuffer(params, 0, new Uint32Array([width, 1, slots.length, mode]));
      dispatch(gather, [params, taps, colors.createView(), low.createView(), keys.createView(), device.createSampler(), result]);
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(result, 0, read, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await read.mapAsync(GPUMapMode.READ);
      const values = new Float32Array(read.getMappedRange()).filter((_, i) => i%4 === 0);
      read.unmap();
      return values;
    }
    const [still, leaving, entering, aligned, slow, rough, missing, edited] = await reconstruct(3);
    const flat = await reconstruct(1);
    if (!(flat[0] >= 100 && flat[0] < still - 5)) throw Error('Flat illumination change left a trail');
    if (leaving !== 100 || entering !== 100 || edited !== 100) throw Error('Conflicting reflection or material history leaked');
    if (!(still > slow && slow > 100)) throw Error('Slow reflection should lose only the distant tap');
    if (aligned !== still || rough !== still || missing !== still) throw Error('Lost compatible stationary history');
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
