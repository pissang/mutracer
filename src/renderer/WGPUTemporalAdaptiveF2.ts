import {adaptiveParamsBytes, adaptivePlanes} from '../temporal/stability.js';
import {adaptiveHorizontal, adaptiveResolve, adaptiveStatistics, adaptiveVertical} from './temporalAdaptiveF2.js';
import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';

export class TemporalAdaptiveF2GPU {
  private readonly params: GPUBuffer;
  private readonly planes: GPUBuffer[];
  private epoch?: number;
  private hasLeft = false;
  private region!: number[];

  static async create(history: TemporalHistoryGPU, scratch: [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer]) {
    const {device} = history;
    const codes = [adaptiveVertical, adaptiveHorizontal, adaptiveStatistics, adaptiveResolve];
    const names = ['vertical', 'horizontal', 'statistics', 'resolve'];
    const pipelines = await Promise.all(codes.map((code, i) => {
      const label = 'F2 adaptive ' + names[i];
      const module = device.createShaderModule({label, code});
      return device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    }));
    return new TemporalAdaptiveF2GPU(history, pipelines, scratch);
  }

  private constructor(private history: TemporalHistoryGPU, private pipelines: GPUComputePipeline[],
    private readonly borrowed: [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer]) {
    const {device, bytes} = history;
    this.params = device.createBuffer({size: adaptiveParamsBytes, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.planes = adaptivePlanes.map(name =>
      device.createBuffer({label: 'F2 ' + name, size: bytes, usage: GPUBufferUsage.STORAGE}));
  }

  // The previous B belongs to a retained TemporalFrame. The current B is
  // only sampled. On the first call the output binding is unused.
  push(scratch: GPUBuffer, previous: GPUBuffer | undefined, current: GPUBuffer, epoch: number,
    region: number[], colors: GPUTextureView, low: GPUTextureView) {
    this.region = region;
    this.run(scratch, previous, {current, epoch, colors, low});
  }

  flush(scratch: GPUBuffer, previous: GPUBuffer) {
    this.run(scratch, previous);
  }

  private run(scratch: GPUBuffer, previous?: GPUBuffer,
    next?: {current: GPUBuffer; epoch: number; colors: GPUTextureView; low: GPUTextureView}) {
    const {device} = this.history;
    const [width, height] = this.region;
    const right = !!next && next.epoch === this.epoch;
    device.queue.writeBuffer(this.params, 0, new Uint32Array([...this.region,
      Number(!!previous), Number(this.hasLeft), Number(right), Number(!next)]));
    const encoder = device.createCommandEncoder();
    const dispatch = (stage: number, ...inputs: (GPUBuffer | GPUTextureView)[]) => {
      const pipeline = this.pipelines[stage];
      const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
        entries: [this.params, ...inputs].map((input, binding) =>
          ({binding, resource: input instanceof GPUBuffer ? {buffer: input} : input}))});
      const pass = encoder.beginComputePass({label: pipeline.label});
      pass.setPipeline(pipeline);
      pass.setBindGroup(0, group);
      pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
      pass.end();
    };
    const [large, moments, tensor, high] = this.borrowed;
    const [residual, center, left] = this.planes;
    if (next) {
      dispatch(0, next.current, next.colors, next.low, scratch, large);
      dispatch(1, next.current, scratch, large, residual, moments, tensor, high);
      dispatch(2, moments, tensor, scratch, large);
    }
    dispatch(3, scratch, large, high, residual, center, left, previous ?? next!.current);
    device.queue.submit([encoder.finish()]);
    this.epoch = next?.epoch;
    this.hasLeft = right;
  }

  dispose() {
    this.params.destroy();
    for (const plane of this.planes) plane.destroy();
  }
}
