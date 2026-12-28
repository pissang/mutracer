import {cameraCutFlag, oidnMotionFlag} from './temporalForwardMotionShader.js';
import {reuseShift, reuseScale} from './temporalLightingShader.js';
import type {createTemporalExchange} from './WGPUTemporalExchange.js';
import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import {createMixedWindowWGSL} from './temporalWindowShader.js';
import type {OfflineSampleTiles} from './OfflineAdaptiveSampling.js';
export {directGeometryWGSL, directWindowWGSL} from './temporalWindowShader.js';
export class DirectWindowGPU {
  private exchange?: Awaited<ReturnType<typeof createTemporalExchange>>;

  readonly rejects: GPUBuffer;
  readonly total: GPUBuffer;
  readonly output: GPUBuffer;
  readonly guides?: {albedo: GPUBuffer; normal: GPUBuffer};
  private readonly params: GPUBuffer;
  private pipeline!: GPUComputePipeline;
  private endpointEligibilityPipeline?: GPUComputePipeline;
  private cameraCutPipeline?: GPUComputePipeline;
  private readonly reflectionSum?: GPUBuffer;
  private readonly experimentBuffer?: GPUBuffer;
  private readonly tilesPerFrame: number;

  private constructor(private readonly history: TemporalHistoryGPU, private readonly adaptiveRadius: boolean,
    accumulateGuides: boolean, private readonly sampleTileSize: number | undefined, private readonly offAxis: boolean,
    private readonly adaptiveLighting: false | 'local') {
    const d = history.device;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    this.total = d.createBuffer({label: 'Direct window weighted sum', size: history.bytes, usage});
    this.output = d.createBuffer({label: 'Direct window normalized output', size: history.bytes, usage});
    if (accumulateGuides) {
      this.guides = {
        albedo: d.createBuffer({label: 'Direct window albedo', size: history.bytes, usage}),
        normal: d.createBuffer({label: 'Direct window normal', size: history.bytes, usage}),
      };
    }
    if (history.reflections) this.reflectionSum = d.createBuffer({label: 'Reflected radiance weighted sum', size: history.bytes, usage});
    this.tilesPerFrame = sampleTileSize
      ? Math.ceil(history.width / sampleTileSize) * Math.ceil(history.height / sampleTileSize) : 0;
    if (sampleTileSize) this.experimentBuffer = d.createBuffer({label: 'Offline temporal sampling',
      size: history.capacity * (this.tilesPerFrame + 1) * 4, usage});
    this.rejects = d.createBuffer({label: 'Direct window validation counts', size: 64, usage});
    this.params = d.createBuffer({label: 'Direct window parameters', size: 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  }

  static async create(history: TemporalHistoryGPU, adaptiveRadius = false, accumulateGuides = false,
    sampleTileSize?: number, offAxis = false, adaptiveLighting = false) {
    const window = new DirectWindowGPU(history, adaptiveRadius, accumulateGuides, sampleTileSize, offAxis, adaptiveLighting ? 'local' : false);
    try {
      window.pipeline = await window.createPipeline(
        createMixedWindowWGSL(accumulateGuides, !!history.reflections, sampleTileSize, false, false, offAxis, false, window.adaptiveLighting));
      if (history.reflections || sampleTileSize) window.cameraCutPipeline = await window.createPipeline(createMixedWindowWGSL(accumulateGuides));
      if (history.reflections?.eligibility) await window.enableEndpointEligibility();
      return window;
    } catch (error) { window.dispose(); throw error; }
  }

  private createPipeline(code: string) {
    const device = this.history.device;
    const module = device.createShaderModule({label: 'Direct temporal window', code});
    return device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
  }

  async enableOIDNExchange() {
    // Sample-weighted windows can have weight > 1 without a single history tap.
    if (this.sampleTileSize) return;
    const {createTemporalExchange} = await import('./WGPUTemporalExchange.js');
    this.exchange = await createTemporalExchange(this.history, this.params, this.total, this.reflectionSum);
  }

  prepareOIDNColor(frame: number, neighbors: readonly number[], color: GPUBuffer, scratch: GPUBuffer) {
    const exchange = this.exchange;
    if (!exchange || !neighbors.length) return;
    // Packing and the accumulated-frame copy have already consumed output.
    // Only this temporary holds moments. Recursive history lives in its own banks.
    return (albedo: GPUBuffer, normal: GPUBuffer) => exchange(frame, neighbors, color, scratch, this.output, albedo, normal);
  }

  async enableEndpointEligibility() {
    this.endpointEligibilityPipeline ??= await this.createPipeline(
      createMixedWindowWGSL(!!this.guides, true, this.sampleTileSize, false, false, this.offAxis, true, this.adaptiveLighting));
  }

  // All accumulation and OIDN exchange dispatches precede post. The next
  // window reinitializes each sum and overwrites the normalized output.
  postScratch() { return [this.total, this.output, this.reflectionSum] as const; }

  get capacity() { return this.history.capacity; }
  get experimentBytes() { return this.experimentBuffer?.size ?? 0; }

  setSampleTiles(frame: number, plan: OfflineSampleTiles) {
    const h = this.history;
    if (!this.experimentBuffer || plan.tileSize !== this.sampleTileSize || plan.width !== h.width || plan.height !== h.height ||
      plan.targets.length !== this.tilesPerFrame || !Number.isInteger(plan.baseSamples) || plan.baseSamples < 1) throw new Error('Temporal sample tiles do not match the window.');
    const offset = h.slot(frame) * (this.tilesPerFrame + 1) * 4;
    h.device.queue.writeBuffer(this.experimentBuffer, offset, new Uint32Array([plan.baseSamples]));
    h.device.queue.writeBuffer(this.experimentBuffer, offset + 4, plan.targets);
  }

  async dispatch(current: number, source: number, symmetric: boolean, stage: number,
    radiusMin: number, radiusMax: number, includeMaterialRevisions = true, checkLighting = false, reuse = 0, limitMotion = false) {
    const h = this.history, d = h.device;
    // Camera-cut validation uses stage 1 without a preceding window initialization.
    const mode = Number(this.adaptiveRadius) | 2 | (Number(includeMaterialRevisions) << 2) |
      (Number(!!this.guides && includeMaterialRevisions) << 3) | (Number(checkLighting) << 4) |
      (symmetric && !includeMaterialRevisions ? cameraCutFlag : 0) | (limitMotion ? oidnMotionFlag : 0) | (Math.round(reuse * reuseScale) << reuseShift);
    d.queue.writeBuffer(this.params, 0, new Uint32Array([h.width, h.height, h.slot(current), h.slot(source),
      source - current, Number(symmetric), stage, mode, radiusMin, radiusMax]));
    const resources = [this.params, h.surface, h.id, h.raw, h.meta, this.total, this.output, h.overflow, this.rejects, h.motion, h.material];
    if (this.guides) resources.push(h.guides, this.guides.albedo, this.guides.normal);
    if (h.reflections && includeMaterialRevisions) {
      resources.push(h.reflections.radiance, h.reflections.endpoint, this.reflectionSum!);
    }
    if (this.experimentBuffer && includeMaterialRevisions) resources.push(this.experimentBuffer);
    const eligibility = includeMaterialRevisions && h.hasEndpointEligibility(current) ? h.reflections?.eligibility : undefined;
    if (eligibility) resources.push(eligibility);
    const pipeline = eligibility ? this.endpointEligibilityPipeline! :
      includeMaterialRevisions ? this.pipeline : this.cameraCutPipeline ?? this.pipeline;
    this.submit(pipeline, resources, current);
  }

  private submit(pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTexture)[], current: number) {
    const {device: d, width, height} = this.history;
    const group = d.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({
      binding, resource: resource instanceof GPUBuffer ? {buffer: resource} : resource.createView({dimension: '2d-array',
        ...(resource === this.history.material ? {baseArrayLayer: current % resource.depthOrArrayLayers, arrayLayerCount: 1} : {})}),
    }))});
    const encoder = d.createCommandEncoder();
    const pass = encoder.beginComputePass();
    pass.setPipeline(pipeline);
    pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(width / 8), Math.ceil(height / 8));
    pass.end();
    d.queue.submit([encoder.finish()]);
  }

  async filter(current: number, neighbors: number[], symmetric: boolean,
    radiusMin = symmetric ? 8 : 17, radiusMax = this.adaptiveRadius ? 16 : radiusMin, lightingRevisions?: (frame: number) => number,
    reuse?: (i: number, j: number) => number,
    limitMotion = false) {
    const frames = this.history.frames;
    if (frames.get(this.history.slot(current)) !== current) throw Error('Current frame is missing.');
    for (const source of neighbors) {
      if (frames.get(this.history.slot(source)) !== source) throw Error('Neighbor frame is missing: ' + source);
    }
    this.history.device.queue.writeBuffer(this.rejects, 0, new Uint32Array(16));
    await this.dispatch(current, current, symmetric, 0, radiusMin, radiusMax);
    for (const source of neighbors) {
      await this.dispatch(current, source, symmetric, 1, radiusMin, radiusMax, true,
        lightingRevisions?.(current) !== lightingRevisions?.(source), reuse?.(current, source), limitMotion);
    }
    await this.dispatch(current, current, symmetric, 2, radiusMin, radiusMax);
    return this.output;
  }

  async read(buffer = this.output, size = buffer.size) {
    const d = this.history.device;
    const staging = d.createBuffer({size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
    try {
      const encoder = d.createCommandEncoder();
      encoder.copyBufferToBuffer(buffer, 0, staging, 0, size);
      d.queue.submit([encoder.finish()]);
      await staging.mapAsync(GPUMapMode.READ);
      return staging.getMappedRange().slice(0);
    } finally { staging.destroy(); }
  }

  memory() {
    const window = this.total.size + this.output.size + this.rejects.size + this.params.size;
    const guides = this.guides ? this.guides.albedo.size + this.guides.normal.size : 0;
    return {total: window + guides + (this.reflectionSum?.size ?? 0) + this.experimentBytes};
  }

  dispose() {
    this.experimentBuffer?.destroy();
    this.reflectionSum?.destroy();
    this.guides?.albedo.destroy();
    this.guides?.normal.destroy();
    this.total.destroy();
    this.output.destroy();
    this.rejects.destroy();
    this.params.destroy();
  }
}
