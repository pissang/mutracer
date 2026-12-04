import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import {packPreviewTaaParams, PREVIEW_TAA_PARAMS_BYTES, previewTaaWGSL} from './previewTaaShader.js';

export class PreviewTaaGPU {
  private readonly buffers: readonly [GPUBuffer, GPUBuffer];
  private readonly params: GPUBuffer;
  private last?: {frame: number; epoch: number};

  private constructor(private readonly history: TemporalHistoryGPU, private readonly pipeline: GPUComputePipeline) {
    const create = (label: string) => history.device.createBuffer({label, size: history.bytes, usage: GPUBufferUsage.STORAGE});
    this.buffers = [create('Preview TAA history A'), create('Preview TAA history B')];
    this.params = history.device.createBuffer({label: 'Preview TAA parameters', size: PREVIEW_TAA_PARAMS_BYTES,
      usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  }

  static async create(history: TemporalHistoryGPU) {
    const device = history.device;
    const label = 'Preview TAA';
    const module = device.createShaderModule({label, code: previewTaaWGSL});
    const pipeline = await device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    return new PreviewTaaGPU(history, pipeline);
  }

  resolve(frame: number, epoch: number, samples: number, input: GPUBuffer, output: GPUBuffer,
    coverage: GPUBuffer, checkCameraCut: boolean, flatBackground: boolean) {
    const h = this.history, device = h.device, bank = frame % 2;
    const reuse = this.last?.epoch === epoch && this.last.frame === frame - 1;
    const previous = reuse ? frame - 1 : frame;
    // High-spp renders already cover the pixel and need less temporal filtering.
    const weight = reuse ? .9 / Math.sqrt(samples) : 0;
    device.queue.writeBuffer(this.params, 0, packPreviewTaaParams(h.width, h.height, h.slot(frame), h.slot(previous),
      h.jitterMotion(frame, previous), h.jitter(frame), weight, reuse && checkCameraCut, flatBackground));
    const bindings = [this.params, input, this.buffers[1 - bank], this.buffers[bank], output, h.motion, h.surface, h.id, coverage, h.guides];
    const group = device.createBindGroup({layout: this.pipeline.getBindGroupLayout(0), entries: bindings.map((value, binding) => ({
      binding, resource: value instanceof GPUBuffer ? {buffer: value} : value.createView({dimension: '2d-array'}),
    }))});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass({label: 'Preview TAA'});
    pass.setPipeline(this.pipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(h.width / 8), Math.ceil(h.height / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
    this.last = {frame, epoch};
  }

  dispose() {
    this.buffers.forEach(buffer => buffer.destroy());
    this.params.destroy();
  }
}
