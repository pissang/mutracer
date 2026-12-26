import type {FrameHistory} from '../temporal/frameHistory.js';
import type {NormalizedTemporalOptions} from '../temporal/options.js';
import type {TemporalAdaptiveF2GPU} from './WGPUTemporalAdaptiveF2.js';
import {mat4} from '../math.js';
import type {Scene} from '../scene/Scene.js';
import {LightPath, StationarySurfaces, stabilityCamera, stabilitySlots, tapBytes} from '../temporal/stability.js';
import {horizontalF2, verticalF2} from './temporalF2.js';
import {createCaptureStability, createGatherStability, resolveStability} from './temporalStabilityShader.js';
import {TemporalRevisionTable} from './temporalRevisionTable.js';
import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';

export class TemporalStabilityGPU {
  readonly lights = new LightPath();
  private surfaces = new StationarySurfaces();
  private cameras = new Map<number, ReturnType<typeof stabilityCamera>>();
  private pending = new Map<number, [number, number][]>();
  private table: TemporalRevisionTable;
  private colors: GPUTexture;
  private low: GPUTexture;
  private keys: GPUTexture;
  private params: GPUBuffer;
  private taps: GPUBuffer;
  private scratch: GPUBuffer;
  private readonly slots: number;
  private sampler: GPUSampler;

  static async create(history: TemporalHistoryGPU, radius: number,
    highFrequencyRetention: NormalizedTemporalOptions['highFrequencyRetention'],
    scratch: [GPUBuffer, GPUBuffer, GPUBuffer, GPUBuffer], sequence?: {frameCount?: number}) {
    const device = history.device;
    async function compile(label: string, code: string) {
      const module = device.createShaderModule({label, code});
      return device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    }
    // Avoid generating or compiling the experimental shaders on the regular path.
    const adaptive = highFrequencyRetention === 'adaptive' ? (await import('./WGPUTemporalAdaptiveF2.js')).TemporalAdaptiveF2GPU : undefined;
    const capture = createCaptureStability(!!highFrequencyRetention, !!history.reflections);
    return new TemporalStabilityGPU(history, radius, sequence?.frameCount, sequence && !adaptive ? scratch[0] : undefined, await compile('Static surface capture', capture),
      await compile('Static surface reconstruction', createGatherStability(!!history.reflections, true)), await compile('Static detail resolve', resolveStability),
      highFrequencyRetention === 'fixed' ? [await compile('F2 vertical', verticalF2), await compile('F2 horizontal', horizontalF2)] : undefined,
      await adaptive?.create(history, scratch));
  }

  private constructor(private history: TemporalHistoryGPU, readonly radius: number, count: number | undefined, private borrowed: GPUBuffer | undefined,
    private capture: GPUComputePipeline, private gather: GPUComputePipeline, private resolve: GPUComputePipeline,
    private fixedPasses?: [GPUComputePipeline, GPUComputePipeline], readonly adaptive?: TemporalAdaptiveF2GPU) {
    const {device, width, height, bytes} = history;
    const slots = this.slots = stabilitySlots(radius, count);
    const texture = (label: string, format: GPUTextureFormat) => device.createTexture({
      label, format, size: [width, height, slots], usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
    this.colors = texture('Static surface colors', 'rgba16float');
    this.low = texture('Local illumination', 'rgba16float');
    this.keys = texture('Stationary surface keys', 'rgba32uint');
    this.sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
    this.table = new TemporalRevisionTable(device, 'Stationary mesh intervals');
    this.params = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    // The shader uses the binding length to unwrap circular frame distances, even in short shots.
    this.taps = device.createBuffer({size: stabilitySlots(radius) * tapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
    this.scratch = borrowed ?? device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE});
  }

  record(frame: number, scene: Scene, projection: ArrayLike<number>, view: Float32Array | number[]) {
    this.cameras.set(frame, stabilityCamera(projection, view));
    this.pending.set(frame, this.surfaces.capture(scene.meshes));
  }

  private dispatch(pipeline: GPUComputePipeline, resources: GPUBindingResource[]) {
    const {device, width, height} = this.history;
    const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
      entries: [{buffer: this.params}, ...resources].map((resource, binding) => ({binding, resource}))});
    const encoder = device.createCommandEncoder();
    const pass = encoder.beginComputePass({label: pipeline.label});
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  store(frame: number, image: GPUBuffer) {
    const {device, width, height, surface, id, reflections, motion} = this.history;
    const rows = this.pending.get(frame)!;
    this.pending.delete(frame);
    const layer = {dimension: '2d' as const, baseArrayLayer: frame % this.slots, arrayLayerCount: 1};
    device.queue.writeBuffer(this.params, 0, new Uint32Array([width, height, this.history.slot(frame), rows.length]));
    this.dispatch(this.capture, [{buffer: image}, surface.createView({dimension: '2d-array'}), id.createView({dimension: '2d-array'}), {buffer: this.table.write(rows)},
      this.colors.createView(layer), this.low.createView(layer), this.keys.createView(layer),
      ...(reflections ? [motion.createView({dimension: '2d-array'}), reflections.endpoint.createView({dimension: '2d-array'}), {buffer: this.history.meta}] : [])]);
  }

  filter(frame: number, count: number, frames: FrameHistory,
    sceneLinear: boolean, crop?: {width: number; height: number; x?: number; y?: number}, previous?: GPUBuffer) {
    const {device, width, height, bytes} = this.history;
    const center = this.cameras.get(frame)!;
    const slots = this.slots;
    const values = new Float32Array(slots * tapBytes / 4);
    let n = 0;
    const add = (j: number) => {
      if (!frames.canReusePost(j, frame)) return;
      const d = Math.abs(frame - j);
      const strength = Math.cos(.5 * Math.PI * d / (this.radius + 1)) ** 2 * this.lights.weight(frame, j, true);
      if (strength < .003) return;
      const source = this.cameras.get(j)!;
      const offset = n++ * tapBytes / 4;
      values.set(mat4.mul(new Float64Array(16), source.matrix, center.inverse), offset);
      const confidence = this.lights.weight(frame, j);
      const stationary = source.matrix.every((v, k) => v === center.matrix[k]);
      // The center tap carries the output frame sample count.
      const weight = j === frame ? frames.get(frame).samples : strength;
      values.set([j % slots, Number(source.perspective) + (stationary ? 2 : 0), weight, .96 * (1 - confidence ** 2)], offset + 16);
    };
    add(frame);
    for (let j = Math.max(0, frame - this.radius); j < Math.min(count, frame + this.radius + 1); j++) {
      if (j !== frame) add(j);
    }
    this.cameras.delete(frame - this.radius);
    device.queue.writeBuffer(this.taps, 0, values);
    device.queue.writeBuffer(this.params, 0, new Uint32Array([width, height, n, Number(center.perspective) + (sceneLinear ? 0 : 2)]));
    this.dispatch(this.gather, [{buffer: this.taps}, this.colors.createView({dimension: '2d-array'}), this.low.createView({dimension: '2d-array'}),
      this.keys.createView({dimension: '2d-array'}), this.sampler, {buffer: this.scratch}]);
    const output = device.createBuffer({label: 'Stabilized temporal output', size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    this.dispatch(this.resolve, [{buffer: this.scratch}, {buffer: output}]);
    if (this.fixedPasses || this.adaptive) {
      // Use the same center that gather read, even during a truncated flush.
      // The gather scratch is free here. Never composite into the history.
      const layer = {dimension: '2d' as const, baseArrayLayer: frame % slots, arrayLayerCount: 1};
      const w = crop?.width ?? width, h = crop?.height ?? height;
      const left = crop?.x ?? Math.floor((width - w) / 2), top = crop?.y ?? Math.floor((height - h) / 2);
      const region = [w, h, top * width + left, width];
      if (this.adaptive) {
        this.adaptive.push(this.scratch, previous, output, frames.get(frame).postDistance, region, this.colors.createView(layer), this.low.createView(layer));
      } else if (this.fixedPasses) {
        device.queue.writeBuffer(this.params, 0, new Uint32Array(region));
        this.dispatch(this.fixedPasses[0], [{buffer: output}, {buffer: this.scratch}, this.colors.createView(layer), this.low.createView(layer)]);
        this.dispatch(this.fixedPasses[1], [{buffer: this.scratch}, {buffer: output}]);
      }
    }
    return output;
  }

  flushAdaptive(previous: GPUBuffer) {
    this.adaptive!.flush(this.scratch, previous);
  }

  dispose() {
    this.adaptive?.dispose();
    this.table.dispose();
    this.colors.destroy(); this.keys.destroy(); this.low.destroy();
    this.params.destroy(); this.taps.destroy(); if (!this.borrowed) this.scratch.destroy();
  }
}
