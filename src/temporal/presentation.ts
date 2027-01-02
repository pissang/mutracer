import type Render from '../Render.js';
import type {DisplayFields} from '../Display.js';
import {createComposePackWGSL} from '../renderer/temporalComposeShader.js';
import {temporalGuideBytes, temporalGuideFormat} from '../renderer/temporalKernels.js';

export interface PresentationInputs { color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer }

/** What a finished frame needs to compose its presentation again. */
export interface TemporalFrameSource {
  readonly samples: number;
  readonly settings: Required<DisplayFields>;
  /** Packed inputs; shared repacked inputs stay valid until the next call. */
  inputs(): PresentationInputs;
  /** Bytes the source retains. */
  readonly bytes: number;
  release(): void;
}

/**
 * Packs presentation inputs from accumulated HDR and a guide layer. Finished frames
 * retain the packer and one guide layer, and share one set of output buffers.
 */
export class PresentationPacker {
  private refs = 1;
  private shared?: PresentationInputs;
  private readonly params: GPUBuffer;

  private constructor(private readonly device: GPUDevice, private readonly pipeline: GPUComputePipeline,
    readonly width: number, readonly height: number) {
    this.params = device.createBuffer({size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST});
  }

  static async create(device: GPUDevice, width: number, height: number, windowedGuides: boolean) {
    const module = device.createShaderModule({label: 'Temporal composition pack', code: createComposePackWGSL(windowedGuides)});
    const pipeline = await device.createComputePipelineAsync({layout: 'auto', compute: {module, entryPoint: 'main'}});
    return new PresentationPacker(device, pipeline, width, height);
  }

  get bytes() { return this.width * this.height * 16; }

  /** Parameter bytes, and the shared inputs once a finished frame was presented. */
  memory() { return this.params.size + (this.shared ? 3 * this.bytes : 0); }

  retain() { this.refs++; return this; }

  release() {
    if (--this.refs) return;
    if (this.shared) for (const buffer of Object.values(this.shared)) buffer.destroy();
    this.shared = undefined;
    this.params.destroy();
  }

  create(label: string): PresentationInputs {
    const make = (name: string) => this.device.createBuffer({label: `${label} ${name}`, size: this.bytes,
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC});
    return {color: make('color'), albedo: make('albedo'), normal: make('normal')};
  }

  /** Packs into `target`, or into the shared buffers when it is omitted. */
  pack(accumulated: GPUBuffer, guides: GPUTexture, guideSlot: number, samples: number,
    extra: readonly GPUBuffer[] = [], target?: PresentationInputs) {
    const out = target ?? (this.shared ??= this.create('Temporal shared presentation'));
    const {device} = this;
    device.queue.writeBuffer(this.params, 0, new Uint32Array([this.width, this.height, samples, guideSlot]));
    const values = [this.params, accumulated, guides, out.color, out.albedo, out.normal, ...extra];
    const group = device.createBindGroup({layout: this.pipeline.getBindGroupLayout(0), entries: values.map((value, binding) => ({binding,
      resource: value instanceof GPUBuffer ? {buffer: value} : value.createView({dimension: '2d-array'})}))});
    const encoder = device.createCommandEncoder({label: 'Temporal composition pack'}), pass = encoder.beginComputePass();
    pass.setPipeline(this.pipeline); pass.setBindGroup(0, group);
    pass.dispatchWorkgroups(Math.ceil(this.width / 8), Math.ceil(this.height / 8)); pass.end();
    device.queue.submit([encoder.finish()]);
    return out;
  }

  // Composition copies HDR into the display pipeline before writing back to the same buffer.
  composeStabilized(render: Render, source: TemporalFrameSource, hdr: GPUBuffer, coverage: boolean) {
    render.engine.display._withSettings(source.settings, () => {
      const input = render._composeExternalDenoiseInput({width: this.width, height: this.height,
        samples: source.samples, ...source.inputs()}, true);
      render._composeExternalHDRDenoisedOutput(hdr, input.color, hdr, coverage);
    });
  }

  /** A finished frame source that packs again from its accumulated HDR and a borrowed or copied guide layer. */
  repackedSource(accumulated: GPUBuffer, guides: GPUTexture, guideSlot: number, samples: number,
    settings: Required<DisplayFields>, borrow = false): TemporalFrameSource {
    // A sequence releases its result before the next push/flush can reuse
    // this layer. Queued results and adaptive lookahead outlive that point.
    if (borrow) return {samples, settings, bytes: 0,
      inputs: () => this.pack(accumulated, guides, guideSlot, samples), release() {}};
    const {device} = this;
    const guide = device.createTexture({label: 'Temporal finished guide', size: [this.width, this.height, 1], format: temporalGuideFormat,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
    const encoder = device.createCommandEncoder({label: 'Temporal finished guide copy'});
    encoder.copyTextureToTexture({texture: guides, origin: [0, 0, guideSlot]}, {texture: guide}, [this.width, this.height, 1]);
    device.queue.submit([encoder.finish()]);
    const packer = this.retain();
    return {samples, settings, bytes: this.width * this.height * temporalGuideBytes, inputs: () => packer.pack(accumulated, guide, 0, samples),
      release: () => { guide.destroy(); packer.release(); }};
  }
}

/** A finished frame source that retains its packed inputs. */
export function retainedSource(inputs: PresentationInputs, samples: number, settings: Required<DisplayFields>): TemporalFrameSource {
  return {samples, settings, inputs: () => inputs, bytes: inputs.color.size * 3,
    release: () => { for (const buffer of Object.values(inputs)) buffer.destroy(); }};
}

export function copyBuffer(device: GPUDevice, source: GPUBuffer, bytes: number, label: string) {
  const target = device.createBuffer({label, size: bytes,
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC | GPUBufferUsage.COPY_DST});
  const encoder = device.createCommandEncoder({label});
  encoder.copyBufferToBuffer(source, 0, target, 0, bytes);
  device.queue.submit([encoder.finish()]);
  return target;
}
