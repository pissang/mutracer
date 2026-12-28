import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import {blurGroup, expandMotion, gatherMotion, invertMotion} from './vectorBlurShader.js';

const paramsBytes = 32, pairBytes = 8, colorBytes = 16;
export function vectorBlurBytes(pixels: number) {
  return paramsBytes + pixels * (2 * pairBytes + colorBytes);
}

/** Scratch is reused across frames. No filtered color is fed back into history. */
export class VectorBlur {
  private readonly params: GPUBuffer;
  private readonly vectors: GPUBuffer;
  private readonly sweep: GPUBuffer;
  private readonly output: GPUBuffer;

  static async create(history: TemporalHistoryGPU, halfFrames: number) {
    const {device} = history;
    const pipelines = await Promise.all([invertMotion, expandMotion, gatherMotion].map((code, index) => {
      const label = 'Vector blur ' + ['invert', 'expand', 'gather'][index];
      const module = device.createShaderModule({label, code});
      return device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    }));
    return new VectorBlur(history, halfFrames, pipelines);
  }

  private constructor(private readonly history: TemporalHistoryGPU, private readonly halfFrames: number,
    private readonly pipelines: GPUComputePipeline[]) {
    const {device, width, height} = history;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST;
    this.params = device.createBuffer({size: paramsBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.vectors = device.createBuffer({size: width * height * pairBytes, usage});
    this.sweep = device.createBuffer({size: this.vectors.size, usage});
    this.output = device.createBuffer({size: width * height * colorBytes, usage: usage | GPUBufferUsage.COPY_SRC});
  }

  apply(color: GPUBuffer, frame: number, past: boolean, future: boolean, encoded: boolean) {
    if (!past && !future) return;
    const h = this.history;
    const {device, width, height} = h;
    const params = new Uint32Array([width, height, h.slot(frame), h.slot(frame+1), Number(past), Number(encoded), 0, 0]);
    new Float32Array(params.buffer)[6] = this.halfFrames;
    device.queue.writeBuffer(this.params, 0, params);
    const encoder = device.createCommandEncoder({label: 'Temporal vector motion blur'});
    // Inversion needs one index per pixel until expand finishes. Alias the output.
    encoder.clearBuffer(this.output, 0, width * height * Uint32Array.BYTES_PER_ELEMENT);
    encoder.clearBuffer(this.sweep);
    const pass = encoder.beginComputePass();
    const dispatch = (pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTexture)[]) => {
      const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
        entries: [this.params, ...resources].map((resource, binding) => ({binding,
          resource: 'createView' in resource ? resource.createView({dimension: '2d-array'}) : {buffer: resource}}))});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(width/blurGroup), Math.ceil(height/blurGroup));
    };
    const [invert, expand, gather] = this.pipelines;
    if (future) dispatch(invert, [h.motion, h.id, this.output]);
    dispatch(expand, [h.motion, this.output, this.vectors, this.sweep, h.surface]);
    dispatch(gather, [h.surface, this.vectors, this.sweep, color, this.output]);
    pass.end();
    encoder.copyBufferToBuffer(this.output, 0, color, 0, this.output.size);
    device.queue.submit([encoder.finish()]);
  }

  dispose() {
    for (const buffer of [this.params, this.vectors, this.sweep, this.output]) buffer.destroy();
  }
}
