import {mat4} from '../math.js';
import type {Scene} from '../scene/Scene.js';
import {LightPath, StationarySurfaces, stabilityCamera, stabilitySlots, tapBytes} from '../temporal/stability.js';
import {captureStability, gatherStability, resolveStability} from './temporalStabilityShader.js';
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
  private sampler: GPUSampler;

  static async create(history: TemporalHistoryGPU, radius: number) {
    const device = history.device;
    async function compile(label: string, code: string) {
      const module = device.createShaderModule({label, code});
      return device.createComputePipelineAsync({label, layout: 'auto', compute: {module, entryPoint: 'main'}});
    }
    return new TemporalStabilityGPU(history, radius, await compile('Static surface capture', captureStability),
      await compile('Static surface reconstruction', gatherStability), await compile('Static detail resolve', resolveStability));
  }

  private constructor(private history: TemporalHistoryGPU, readonly radius: number,
    private capture: GPUComputePipeline, private gather: GPUComputePipeline, private resolve: GPUComputePipeline) {
    const {device, width, height, bytes} = history;
    const slots = stabilitySlots(radius);
    const texture = (label: string, format: GPUTextureFormat) => device.createTexture({
      label, format, size: [width, height, slots], usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
    this.colors = texture('Static surface colors', 'rgba16float');
    this.low = texture('Local illumination', 'rgba16float');
    this.keys = texture('Stationary surface keys', 'rgba32uint');
    this.sampler = device.createSampler({magFilter: 'linear', minFilter: 'linear'});
    this.table = new TemporalRevisionTable(device, 'Stationary mesh intervals');
    this.params = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
    this.taps = device.createBuffer({size: slots * tapBytes, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST});
    this.scratch = device.createBuffer({size: bytes, usage: GPUBufferUsage.STORAGE});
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
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    device.queue.submit([encoder.finish()]);
  }

  store(frame: number, image: GPUBuffer) {
    const {device, width, height, surface, id} = this.history;
    const rows = this.pending.get(frame)!;
    this.pending.delete(frame);
    const layer = {dimension: '2d' as const, baseArrayLayer: frame % stabilitySlots(this.radius), arrayLayerCount: 1};
    device.queue.writeBuffer(this.params, 0, new Uint32Array([width, height, this.history.slot(frame), rows.length]));
    this.dispatch(this.capture, [{buffer: image}, surface.createView(), id.createView(), {buffer: this.table.write(rows)},
      this.colors.createView(layer), this.low.createView(layer), this.keys.createView(layer)]);
  }

  filter(frame: number, count: number, epochs: (frame: number) => number) {
    const {device, width, height, bytes} = this.history;
    const center = this.cameras.get(frame)!;
    const slots = stabilitySlots(this.radius);
    const values = new Float32Array(slots * tapBytes / 4);
    let n = 0;
    const add = (j: number) => {
      if (epochs(j) !== epochs(frame)) return;
      const d = Math.abs(frame - j);
      const strength = Math.cos(.5 * Math.PI * d / (this.radius + 1)) ** 2 * this.lights.weight(frame, j, true);
      if (strength < .003) return;
      const source = this.cameras.get(j)!;
      const offset = n++ * tapBytes / 4;
      values.set(mat4.mul(new Float64Array(16), source.matrix, center.inverse), offset);
      const confidence = this.lights.weight(frame, j);
      values.set([j % slots, Number(source.perspective), strength, .96 * (1 - confidence ** 2)], offset + 16);
    };
    add(frame);
    for (let j = Math.max(0, frame - this.radius); j < Math.min(count, frame + this.radius + 1); j++) {
      if (j !== frame) add(j);
    }
    this.cameras.delete(frame - this.radius);
    device.queue.writeBuffer(this.taps, 0, values);
    device.queue.writeBuffer(this.params, 0, new Uint32Array([width, height, n, Number(center.perspective)]));
    this.dispatch(this.gather, [{buffer: this.taps}, this.colors.createView(), this.low.createView(),
      this.keys.createView(), this.sampler, {buffer: this.scratch}]);
    const output = device.createBuffer({label: 'Stabilized temporal output', size: bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
    this.dispatch(this.resolve, [{buffer: this.scratch}, {buffer: output}]);
    return output;
  }

  dispose() {
    this.table.dispose();
    this.colors.destroy(); this.keys.destroy(); this.low.destroy();
    this.params.destroy(); this.taps.destroy(); this.scratch.destroy();
  }
}
