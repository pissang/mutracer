import {createTemporalExchange} from '../../src/renderer/WGPUTemporalExchange';
import {temporalGuideFormat, temporalMaterialFormat, temporalMotionFormat} from '../../src/renderer/temporalKernels';

function check(ok: boolean, reason: string) {
  if (!ok) throw new Error(reason);
}

// A compressed plane stops three frames before the current slot. Its colors
// carry unique blue-channel IDs so we can verify entire RGB tuples, not sums.
export async function exerciseTemporalExchange(device: GPUDevice) {
  const width = 65, height = 49, pixels = width*height, bytes = pixels*16;
  const resources: (GPUTexture | GPUBuffer)[] = [];
  const buffer = (usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST, size = bytes) => {
    const b = device.createBuffer({size, usage});
    resources.push(b);
    return b;
  };
  const texture = (format: GPUTextureFormat, data: Uint32Array, layers = 4) => {
    const size = {width, height, depthOrArrayLayers: layers};
    const t = device.createTexture({size, format, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
    resources.push(t);
    device.queue.writeTexture({texture: t}, data, {bytesPerRow: data.byteLength / (layers*height), rowsPerImage: height}, size);
    return t;
  };
  try {
    const source = new Float32Array(4*pixels);
    const weights = new Float32Array(4*pixels).fill(2);
    const motion = new Uint32Array(8*pixels);
    for (let i = 0; i < pixels; i++) {
      const bright = i%width%8 < 2 && Math.floor(i/width)%8 < 2;
      source.set([bright ? 2 : .08, bright ? 1 : .06, (i+1)/pixels*.001, 1 - (i%3)*.0001], i*4);
      if (i%11 === 0) weights[i*4+3] = 1;
      for (let layer = 0; layer < 4; layer++) {
        const j = (layer*pixels+i)*2;
        // Frame 5 is in slot 1. Slot 2 (frame 2) has backwards flow
        // alternating between -1 and 1 in each direction, in packed f16.
        if (layer === 2) motion[j] = ((i%width+4)%8 < 4 ? 0x3c00 : 0xbc00) |
          ((Math.floor(i/width)+4)%8 < 4 ? 0x3c000000 : 0xbc000000);
        motion[j+1] = 3 | (255 << 2);
      }
    }
    const history = {device, width, height, capacity: 4, slot: (i: number) => i%4, guideSlot: () => 0,
      id: texture('rgba32uint', new Uint32Array(16*pixels).fill(1)),
      material: texture(temporalMaterialFormat, new Uint32Array(4*pixels).fill(24576)),
      guides: texture(temporalGuideFormat, new Uint32Array(2*pixels).fill(0xff808080), 1),
      motion: texture(temporalMotionFormat, motion)};
    const params = buffer(GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST, 48);
    const color = buffer(), scratch = buffer(), stats = buffer(), guide = buffer(), sum = buffer();
    const staging = buffer(GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST);
    device.queue.writeBuffer(guide, 0, new Float32Array(4*pixels).fill(.5));
    device.queue.writeBuffer(sum, 0, weights);
    const exchange = await createTemporalExchange(history, params, sum);
    async function apply(neighbors: number[]) {
      device.queue.writeBuffer(color, 0, source);
      exchange(5, neighbors, color, scratch, stats, guide, guide);
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(color, 0, staging, 0, bytes);
      device.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      const result = new Float32Array(staging.getMappedRange().slice(0));
      staging.unmap();
      return result;
    }
    const cut = await apply([4,3]);
    check(cut.every((v,i) => v === source[i]), 'Motion before a cut affected the exchange');
    const result = await apply([4,3,2]);
    const seen = new Set<number>();
    for (let i = 0; i < pixels; i++) {
      const offset = 4*i;
      const j = Math.round(result[offset+2]*pixels*1000)-1;
      check(!seen.has(j), 'The exchange duplicated a source pixel');
      seen.add(j);
      for (let c = 0; c < 3; c++) check(result[offset+c] === source[4*j+c], 'The exchange changed RGB');
      check(result[offset+3] === source[offset+3], 'The exchange moved coverage');
      if (weights[offset+3] === 1) check(j === i, 'The exchange moved a pixel without history');
    }
    check(result.some((v,i) => v !== source[i]), 'The third stopped frame lost compression support');
    const repeat = await apply([4,3,2]);
    check(repeat.every((v,i) => result[i] === v), 'The exchange was not deterministic');
  } finally {
    for (const resource of resources) resource.destroy();
  }
}
