import type {Render} from '@meimu/mutracer';
import type {TemporalDenoiser} from './oidn3Runtime';
import {aovResolveRecordTypes} from '../../../src/renderer/wgsl/aovResolve.wgsl';
import {invalidateTemporalHistory, type PreviousTemporalFrame} from '../../../src/temporal/invalidation';
import {oidn3OutputSize} from './oidn3Resolution';

const WEIGHTS = 'https://media.githubusercontent.com/media/RenderKit/oidn-weights/8dbb37d77409ddc85afe581898600b2d6e175358/rtvtdu_col_dsalb_nrm_rgh_z_mvzb_i8.tza';
const GUIDE_GROUP_SIZE = 8;
const VIEWPORT_IMAGES = [
  ['diffuse albedo', 3], ['specular albedo', 3], ['normal', 3], ['roughness', 1],
  ['depth', 1], ['motion', 3]
] as const;

// The primary records are bottom-up. The resolved color and OIDN inputs are top-down.
// Use packed scalar arrays since WGSL arrays of vec3 have a four-component stride.
const guides = /* wgsl */ `
${aovResolveRecordTypes}
@group(0) @binding(0) var<storage, read> center: array<AovResolvedCenter>;
@group(0) @binding(1) var<storage, read> accumulation: array<AovResolvedAccumulation>;
@group(0) @binding(2) var<storage, read_write> diffuse: array<f32>;
@group(0) @binding(3) var<storage, read_write> specular: array<f32>;
@group(0) @binding(4) var<storage, read_write> normal: array<f32>;
@group(0) @binding(5) var<storage, read_write> roughness: array<f32>;
@group(0) @binding(6) var<storage, read_write> depth: array<f32>;
@group(0) @binding(7) var<storage, read_write> motion: array<f32>;
struct Params { size: vec2u, jitterCorrection: vec2f, flatBackground: u32 }
@group(0) @binding(8) var<uniform> params: Params;
@group(0) @binding(9) var rawColor: texture_2d<f32>;
@group(0) @binding(10) var rawAlbedo: texture_2d<f32>;
@group(0) @binding(11) var coveredColor: texture_storage_2d<rgba32float, write>;

@compute @workgroup_size(${GUIDE_GROUP_SIZE}, ${GUIDE_GROUP_SIZE})
fn main(@builtin(global_invocation_id) id: vec3u) {
  let size = params.size;
  if (any(id.xy >= size)) { return; }
  let i = id.x + id.y * size.x;
  let source = id.x + (size.y - 1u - id.y) * size.x;
  let surface = bitcast<vec4f>(center[source + size.x * size.y].identity);
  let pixel = accumulation[source];
  let m = center[source].motion;
  // An absent previous point projects to zero depth without injecting a false velocity.
  let invalidMotion = vec3f(0.0, 0.0, -select(surface.w, 3.402823466e38, surface.w <= 0.0));
  let delta = select(invalidMotion, vec3f(m.xy + params.jitterCorrection, m.w - surface.w), m.w > 0.);
  let d = saturate(pixel.diffuse.rgb / max(pixel.diffuse.w, 1.));
  let s = saturate(pixel.specular.rgb / max(pixel.specular.w, 1.));
  for (var c = 0u; c < 3u; c++) {
    diffuse[i * 3u + c] = d[c];
    specular[i * 3u + c] = s[c];
    normal[i * 3u + c] = surface[c];
    motion[i * 3u + c] = delta[c];
  }
  roughness[i] = saturate(pixel.geometry.y / max(pixel.position.w, 1.));
  depth[i] = surface.w;
  if (params.flatBackground != 0u) {
    let uv = vec2i(id.xy);
    let color = textureLoad(rawColor, uv, 0);
    textureStore(coveredColor, uv, vec4f(color.rgb, textureLoad(rawAlbedo, uv, 0).a));
  }
}`;

type Jitter = readonly [number, number];

export function oidnJitter(current: Jitter, previous?: Jitter) {
  // OIDN takes the projected image shift in top-down pixels. MuTracer stores the bottom-up ray offset.
  const jitter: Jitter = [-current[0], current[1]];
  // Remove the previous-minus-current image shift already included by the AOV reprojection.
  const correction: Jitter = previous ? [jitter[0] - previous[0], jitter[1] - previous[1]] : [0, 0];
  return {jitter, correction};
}

export class Oidn3Preview {
  private detach?: () => void;
  private model?: TemporalDenoiser;
  private output?: GPUTexture;
  private coveredColor?: GPUTexture;
  private pipeline?: GPUComputePipeline;
  private buffers: GPUBuffer[] = [];
  private previous?: {jitter: Jitter; frame: PreviousTemporalFrame};
  _onSpatialStage?: (stage: 'denoise' | 'temporal') => void;

  attach(render: Render) {
    this.detach = render._attachTemporal(
      ['centerDepth', 'centerNormal', 'motion', 'roughness', 'diffuseAlbedo', 'specularAlbedo'],
      {jitter: true, viewportGuides: true}
    );
  }

  async prepare(render: Render) {
    const device = render.engine.device;
    if (!device) throw new Error('OIDN 3 Temporal requires WebGPU.');
    this.previous = undefined;
    if (this.model && this.model.getDevice() !== device) {
      this.releaseResources();
      this.model?.dispose();
      this.model = undefined;
      this.pipeline = undefined;
    } else {
      // A new preview shot can keep the same input and output dimensions.
      this.model?.reset();
    }
    const input = render._temporalCaptureSize();
    const {width, height} = input;
    const outputSize = oidn3OutputSize(input, render.engine.display.canvas, device.limits);
    if (!this.model) {
      const {loadTemporalDenoiser} = await import('./oidn3Runtime');
      this.model = await loadTemporalDenoiser(WEIGHTS, {device, priority: 'throughput'});
    }
    this.pipeline ??= await device.createComputePipelineAsync({
      label: 'MuTracer OIDN 3 guides', layout: 'auto',
      compute: {module: device.createShaderModule({code: guides}), entryPoint: 'main'}
    });
    await checkedGPU(device, () => {
      if (this.coveredColor?.width !== width || this.coveredColor.height !== height) {
        this.releaseGuides();
        for (const [name, channels] of VIEWPORT_IMAGES) {
          this.buffers.push(device.createBuffer({label: `OIDN 3 ${name}`, size: width * height * channels * 4,
            usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_SRC}));
        }
        this.buffers.push(device.createBuffer({size: 24, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST}));
        this.coveredColor = device.createTexture({label: 'OIDN 3 color and coverage', size: input, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
      }
      if (this.output?.width !== outputSize.width || this.output.height !== outputSize.height) {
        this.output?.destroy();
        this.output = device.createTexture({label: 'OIDN 3 reconstruction', size: outputSize, format: 'rgba32float',
          usage: GPUTextureUsage.STORAGE_BINDING | GPUTextureUsage.TEXTURE_BINDING});
      }
    });
    await this.model.prepareForImage(width, height, {upscale: outputSize});
  }

  cut() {
    this.previous = undefined;
    this.model?.reset();
  }

  async denoise(render: Render) {
    const device = render.engine.device;
    const {model, pipeline, coveredColor, output} = this;
    if (!device || !model || model.getDevice() !== device || !pipeline || !coveredColor || !output) {
      throw new Error('OIDN 3 preview is not prepared.');
    }
    const [diffuseAlbedo, specularAlbedo, normal, roughness, depth, motion, params] = this.buffers;
    const metadata = render._temporalMetadata;
    const {cut, next} = invalidateTemporalHistory(this.previous?.frame, {...metadata, jittered: !!metadata.jitter},
      {mode: 'viewport', historyInvalidation: 'auto', cutOnJitterChange: true});
    if (cut) this.cut();
    const {jitter, correction} = oidnJitter(metadata.jitter ?? [0, 0], this.previous?.jitter);
    await render._captureTemporal(async input => {
      if (!('records' in input)) throw new Error('Missing OIDN 3 guide records.');
      const {width, height, records, color, albedo} = input;
      const flatBackground = !!input.flatBackground;
      this._onSpatialStage?.('denoise');
      await checkedGPU(device, () => {
        const words = new Uint32Array(6);
        words.set([width, height]);
        new Float32Array(words.buffer, 8).set(correction);
        words[4] = Number(flatBackground);
        device.queue.writeBuffer(params, 0, words);
        const bindings = [records.center, records.accumulation, diffuseAlbedo, specularAlbedo,
          normal, roughness, depth, motion, params];
        const group = device.createBindGroup({layout: pipeline.getBindGroupLayout(0),
          entries: [...bindings.map((buffer, binding) => ({binding, resource: {buffer}})),
            ...[color, albedo, coveredColor].map((tex, index) => ({binding: bindings.length + index, resource: tex.createView()}))]});
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginComputePass();
        pass.setPipeline(pipeline);
        pass.setBindGroup(0, group);
        pass.dispatchWorkgroups(Math.ceil(width / GUIDE_GROUP_SIZE), Math.ceil(height / GUIDE_GROUP_SIZE));
        pass.end();
        device.queue.submit([encoder.finish()]);
      });
      const guide = (data: GPUBuffer, channels: number) => ({data, width, height, channels, format: 'float32' as const});
      await model.denoise({
        color: flatBackground ? coveredColor : color,
        diffuseAlbedo: guide(diffuseAlbedo, 3), specularAlbedo: guide(specularAlbedo, 3),
        normal: guide(normal, 3), roughness: guide(roughness, 1), depth: guide(depth, 1),
        motion: guide(motion, 3)
      }, {jitter, output});
    }, undefined, true);
    this.previous = {jitter, frame: next};
    return () => {
      // Color controls can change during inference. Apply them before installing the filtered HDR.
      render.engine.display._configure(render);
      render._output!.setReconstructedHDR!(output);
      return render;
    };
  }

  dispose() {
    this.detach?.();
    this.detach = undefined;
    this.previous = undefined;
    this.releaseResources();
    this.model?.dispose();
    this.model = undefined;
    this.pipeline = undefined;
  }

  private releaseResources() {
    this.output?.destroy();
    this.output = undefined;
    this.releaseGuides();
  }

  private releaseGuides() {
    this.coveredColor?.destroy();
    this.coveredColor = undefined;
    for (const buffer of this.buffers) buffer.destroy();
    this.buffers = [];
  }
}

async function checkedGPU(device: GPUDevice, encode: () => void) {
  device.pushErrorScope('out-of-memory');
  device.pushErrorScope('validation');
  try { encode(); }
  finally {
    const errors = await Promise.all([device.popErrorScope(), device.popErrorScope()]);
    const error = errors.find(Boolean);
    if (error) throw new Error(error.message);
  }
}
