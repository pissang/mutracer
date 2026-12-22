import {oidnMotionFlag} from './temporalForwardMotionShader.js';
import {reuseShift, reuseScale} from './temporalLightingShader.js';
import type {createTemporalExchange} from './WGPUTemporalExchange.js';
import type {TemporalHistoryGPU} from './WGPUTemporalHistory.js';
import {previewAtrousBankBytes} from './previewAtrousShader.js';
import {createInteractiveWindowWGSL, createMixedWindowWGSL, type InteractiveWindowOptions} from './temporalWindowShader.js';
import type {OfflineSampleTiles} from './OfflineAdaptiveSampling.js';
export {directGeometryWGSL, directWindowWGSL} from './temporalWindowShader.js';
export class DirectWindowGPU {
  private exchange?: Awaited<ReturnType<typeof createTemporalExchange>>;

  readonly rejects: GPUBuffer;
  readonly total: GPUBuffer;
  readonly output: GPUBuffer;
  readonly guides?: {albedo: GPUBuffer; normal: GPUBuffer};
  readonly albedoHistory?: GPUBuffer;
  /**
   * Two banks of demodulated luminance moments and history length, indexed by
   * frame parity and `bankBytes` apart. With the split each pixel holds the
   * diffuse then the specular moments.
   */
  readonly moments?: {buffer: GPUBuffer; bankBytes: number};
  /** Two banks of accumulated specular radiance, then the current frame's captured input, `bankBytes` apart. */
  readonly specular?: {buffer: GPUBuffer; bankBytes: number};
  private readonly params: GPUBuffer;
  private pipeline!: GPUComputePipeline;
  private readonly recursive?: readonly [GPUBuffer, GPUBuffer];
  private recursiveFrame?: number;
  private endpointEligibilityPipeline?: GPUComputePipeline;
  private cameraCutPipeline?: GPUComputePipeline;
  private readonly reflectionSum?: GPUBuffer;
  private readonly experimentBuffer?: GPUBuffer;
  private readonly tilesPerFrame: number;

  private constructor(private readonly history: TemporalHistoryGPU, private readonly adaptiveRadius: boolean,
    accumulateGuides: boolean, private readonly sampleTileSize: number | undefined, private readonly offAxis: boolean,
    private readonly interactive: boolean, recursive: boolean, guideHistory: boolean, moments = false, specular = false,
    private readonly jittered = false, private readonly adaptiveLighting = false) {
    const d = history.device;
    const usage = GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC;
    this.total = d.createBuffer({label: 'Direct window weighted sum', size: history.bytes, usage});
    this.output = d.createBuffer({label: 'Direct window normalized output', size: history.bytes, usage});
    if (recursive) {
      this.recursive = [
        d.createBuffer({label: 'Recursive temporal history A', size: history.bytes, usage: GPUBufferUsage.STORAGE}),
        d.createBuffer({label: 'Recursive temporal history B', size: history.bytes, usage: GPUBufferUsage.STORAGE}),
      ];
    }
    // Two packed albedo banks share one storage binding.
    if (guideHistory) this.albedoHistory = d.createBuffer({label: 'Recursive temporal albedo history', size: history.bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC});
    if (guideHistory && moments) {
      // Banks share one binding so the window stays within ten storage buffers.
      const pixels = history.width * history.height;
      const bankBytes = previewAtrousBankBytes(pixels, specular ? 2 : 1);
      this.moments = {bankBytes, buffer: d.createBuffer({label: 'Interactive luminance moments', size: 2 * bankBytes,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC})};
      if (specular) {
        const bankBytes = previewAtrousBankBytes(pixels, 1);
        this.specular = {bankBytes, buffer: d.createBuffer({label: 'Interactive specular history and input', size: 3 * bankBytes, usage})};
      }
    }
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
    this.params = d.createBuffer({label: 'Direct window parameters', size: jittered ? 64 : 48, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  }

  static async create(history: TemporalHistoryGPU, adaptiveRadius = false, accumulateGuides = false,
    sampleTileSize?: number, offAxis = false, interactive = false, historyRadius = 0, interactiveOptions?: InteractiveWindowOptions, adaptiveLighting = false) {
    const recursive = interactive && historyRadius > 0;
    const window = new DirectWindowGPU(history, adaptiveRadius, accumulateGuides, sampleTileSize, offAxis,
      interactive, recursive, recursive && !!interactiveOptions?._guideHistory, !!interactiveOptions?._moments,
      !!interactiveOptions?._moments && !!interactiveOptions._specular, !!interactiveOptions?._jittered, adaptiveLighting);
    try {
      window.pipeline = await window.createPipeline(interactive ? createInteractiveWindowWGSL(!!window.recursive, interactiveOptions) :
        createMixedWindowWGSL(accumulateGuides, !!history.reflections, sampleTileSize, false, false, offAxis, false, adaptiveLighting));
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
      (Number(symmetric && !includeMaterialRevisions) << 7) | (limitMotion ? oidnMotionFlag : 0) | (Math.round(reuse * reuseScale) << reuseShift);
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
    this.submit(pipeline, resources);
  }

  private dispatchInteractive(current: number, source: number, stage: 0 | 1, radius: number,
    checkLighting: boolean, countCameraCoverage: boolean) {
    const h = this.history;
    const hasPrevious = stage === 0 && source === current - 1 && this.recursiveFrame === source;
    const mode = 4 | (Number(checkLighting) << 4) | (Number(countCameraCoverage) << 6) | (Number(hasPrevious) << 8);
    const params = new ArrayBuffer(this.params.size);
    new Uint32Array(params).set([h.width, h.height, h.slot(current), h.slot(source),
      source - current, 0, stage, mode, radius, radius, current % 2]);
    if (this.jittered) new Float32Array(params, 48, 2).set(h.jitterMotion(current, source));
    h.device.queue.writeBuffer(this.params, 0, params);
    const resources = [this.params, h.surface, h.id, h.raw, h.meta, this.total, this.output, h.overflow, this.rejects, h.motion, h.material];
    if (this.recursive) {
      const target = current % 2;
      resources.push(this.recursive[1 - target], this.recursive[target]);
    }
    if (this.albedoHistory) resources.push(h.guides, this.albedoHistory);
    if (this.moments) resources.push(this.moments.buffer);
    if (this.specular) resources.push(this.specular.buffer);
    this.submit(this.pipeline, resources);
  }

  private submit(pipeline: GPUComputePipeline, resources: (GPUBuffer | GPUTexture)[]) {
    const {device: d, width, height} = this.history;
    const group = d.createBindGroup({layout: pipeline.getBindGroupLayout(0), entries: resources.map((resource, binding) => ({
      binding, resource: resource instanceof GPUBuffer ? {buffer: resource} : resource.createView({dimension: '2d-array'}),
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
    onCameraCoverage?: (surfacePixels: number, acceptedPixels: number) => void, reuse?: (i: number, j: number) => number,
    limitMotion = false) {
    const frames = this.history.frames;
    if (frames.get(this.history.slot(current)) !== current) throw Error('Current frame is missing.');
    for (const source of neighbors) {
      if (frames.get(this.history.slot(source)) !== source) throw Error('Neighbor frame is missing: ' + source);
    }
    if (this.interactive) {
      const previous = radiusMax > 0 && neighbors.includes(current - 1) ? current - 1 : current;
      if (onCameraCoverage) this.history.device.queue.writeBuffer(this.rejects, 0, new Uint32Array(2));
      this.dispatchInteractive(current, previous, 0, radiusMax,
        lightingRevisions?.(current) !== lightingRevisions?.(previous), !!onCameraCoverage);
      // On an epoch boundary the previous frame is omitted, so the pass
      // overwrites every pixel without ever reading the old recursive state.
      this.recursiveFrame = current;
      if (onCameraCoverage) {
        void this.read(this.rejects, 8).then(buffer => {
          const [accepted, surfaces] = new Uint32Array(buffer);
          onCameraCoverage(surfaces, accepted);
        }, () => { /* Device loss is handled by the denoiser. */ });
      }
      if (radiusMax >= 2 && neighbors.includes(current - 2)) {
        this.dispatchInteractive(current, current - 2, 1, radiusMax,
          lightingRevisions?.(current) !== lightingRevisions?.(current - 2), false);
      }
      return this.output;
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

  /** Recursive radiance history written by frame `frame`, if the window keeps one. */
  recursiveHistory(frame: number) {
    return this.recursive?.[frame % 2];
  }

  memory() {
    const window = this.total.size + this.output.size + this.rejects.size + this.params.size;
    const guides = this.guides ? this.guides.albedo.size + this.guides.normal.size : 0;
    const recursive = this.recursive ? 2 * this.history.bytes : 0;
    const moments = (this.moments?.buffer.size ?? 0) + (this.specular?.buffer.size ?? 0);
    return {total: window + guides + recursive + moments + (this.reflectionSum?.size ?? 0) +
      (this.albedoHistory?.size ?? 0) + this.experimentBytes};
  }

  dispose() {
    this.albedoHistory?.destroy();
    this.moments?.buffer.destroy();
    this.specular?.buffer.destroy();
    this.recursive?.forEach(buffer => buffer.destroy());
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
