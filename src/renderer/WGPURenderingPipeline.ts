import {encodeTraceTiles} from './traceTiles.js';
import type {PreviewJitter} from './previewJitter.js';
import {WEBGPU_RASTER_ALIGNMENT, type RasterWindow} from './rasterWindow.js';
import {oidnHighlightWGSL} from './wgsl/oidnHighlight.wgsl.js';
import type {DisplayParityAccumulation, DisplayParityGPUAccumulation, DisplayParityTarget} from './displayParityDiagnostics.js';
import {toneUniforms, sameToneUniforms} from './toneMapping.js';
import {hdrResolveWGSL} from './wgsl/compose.frag.wgsl.js';
import {getOIDNGuidePasses} from './WGPUOIDNGuides.js';
import {displayAovKind, DEFAULT_AOV_DISPLAY, type AovDisplayOptions} from './aovDisplay.js';
import {WGPUAov} from './WGPUAov.js';
import {aovMask, COMPACT_AOV_KINDS, DISPLAY_AOV_SAMPLE_CAP} from './aov.js';
import {createReconstructedLayersPass, createReconstructedShadowPass, createWebGPUComposePass} from './WGPUComposePass.js';
import {DisplayPostProcess} from './DisplayPostProcess.js';
import {customDenoiseLayersMain, customDenoiseCoverageMain} from './wgsl/customDenoise.wgsl.js';
import { WGPUCanvasSurface } from './WGPUCanvasSurface.js';
import { WGPUScratchBuffer } from './WGPUScratchBuffer.js';
import { WGPUScratchTexture } from './WGPUScratchTexture.js';
import { ScratchPool } from './ScratchPool.js';
import {GPUReadbackPool} from './GPUReadbackPool.js';
import {materialReadbackBytes, MaterialReadbacks, pendingMaterialChecks} from './materialReceipt.js';
import { createTimeQuery, GPUTraceQueue } from './GPUTraceQueue.js';
import { makeRenderPipeline, type TraceSettings, type RenderPipeline } from './renderPipeline.js';
import { textureBytes } from './gpuMemory.js';
import type { TargetPipeline } from './accumulationTarget.js';
// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.
import type { SceneBackground } from '../scene/Scene.js';
import Camera from '../scene/Camera.js';

import { WGPUFullQuadPass } from './WGPUFullQuadPass.js';
import WGPURayTracePass from './WGPURayTracePass.js';
import type {MaterialTextureSelection} from './wgpuBindless.js';
import {
  compositeDenoiseDisplayMain,
  linearToSrgbDefine
} from './wgsl/compose.frag.wgsl.js';
import halton from './halton.js';
import { makeTileRender, makeTileRenderWithPredict } from './TileRender.js';
import { WORKGROUP_SIZE } from './wgsl/rayTrace.compute.js';
import type { ToneMappingParams } from './RenderingPipeline.js';
import type { DisplayChannel } from './RenderingPipeline.js';
import type { ColorRGB } from '../types.js';
import { WGPURayTraceOutputPass } from './WGPURayTraceOutput.js';
import { vec3 } from '../math.js';

import WGPUBloomPass from './WGPUBloomPass.js';
import { WGPUComputePass } from './WGPUComputePass.js';
import WGPUHDRPeakMeter from './WGPUHDRPeakMeter.js';
import { type JNLMDenoiser } from './jnlm.js';
import { oidnImageOptions, type DenoiserHandle, type OIDNWeb, type OIDNWebGPUData, type OIDNWebGPUOutputData } from './denoiser.js';
import type { WGPUJNLMDenoisePass } from './WGPUJNLMDenoiser.js';

export interface WGPURenderingPipelineOptions {
  presentationFormat?: GPUTextureFormat;
  materialTextures?: MaterialTextureSelection;
  pathCompaction?: boolean; lightSampling?: import('./lightConstants.js').LightSamplingMode;
  shaderPrefetch?: WGPURayTracePass['shaderPrefetch'];
}

function makeWGPUAccumulationTarget(
  canvas: HTMLCanvasElement | OffscreenCanvas,
  device: GPUDevice,
  rayTracePass: WGPURayTracePass,
  surface: WGPUCanvasSurface,
  scratch: ScratchPool,
  customJobs: Set<Promise<unknown>>,
  traceQueue: GPUTraceQueue
) {
  let sampleRenderedCallback: (
    sampleCount: number,
    isFirstFrame: boolean,
    frameTime: number
  ) => void = () => { };

  let batchSamples = false;
  let realtimeBatchBudgetMs = Infinity;
  // Samples traced between display frames skip the resolve and composition;
  // the next presentation or read resolves them once.
  let realtimeDeferPostProcess = false;
  let postProcessPending = false;
  // Resolve uses the configuration that produced these buffers, even if another
  // target has since changed the shared trace pass's caustic settings.
  let sampledOutput: ReturnType<WGPURayTracePass['getOutputBuffer']> | undefined;
  let offlineSamplesPerBatch = 0;
  let deferPostProcess = false;
  let sampleSequenceOffset = 0;
  let sqrtRoulette = false;

  const aov = new WGPUAov(device);
  let aovCamera: Camera | undefined;
  let sampleCount = 0;
  let elapsedFrameTime = 32;
  let elapsedTileTime: number | undefined;
  let tileTimingGeneration = 0;
  let causticBatchTimeMs=0,photonBatchTimeMs=0;
  let lastGpuTraceTiming:
    | {
      causticTimeMs?:number;
      photonMappingTimeMs?:number;
      photonStagesMs?:number[];
      pathTracingTimeMs?:number;
      tileTimeMs: number;
      tileTimePerSampleMs?: number;
      estimatedFullFrameTimeMs: number;
      tileCount: number;
    }
    | undefined;
  let displayTrace: string[] | undefined;
  let diagnosticsReadbackPromise: Promise<void> = Promise.resolve();

  let isFirstFrame = true;
  let graphGeneration = 0;
  let disposed = false;

  let needsUpdatePredicting = true;
  let isPredictingFrame = false;

  let renderWidth = 0;
  let renderHeight = 0;
  let screenWidth = 0;
  let screenHeight = 0;

  const targetKey = {};
  let execution: TraceSettings | undefined;
  let temporalReflections = false;

  let resolvedSamples = 0;
  let resolvedHasShadowCatcher = false;
  let pendingFlatBackground = [0, 0, 0, 0];
  let temporalCoverageOutput = false;
  let resolvedFlatBackground = [0, 0, 0, 0];
  let presentationTexture: GPUTexture | undefined;
  let presentationDenoised = false;
  const displayPostProcess = new DisplayPostProcess(device);
  let denoiseValid = false;

  let maxTimePerTile = 21;

  let bloomIntensity = 0;
  // Sample count of this accumulation's last bloom refresh.
  let bloomSamples = 0;
  let bloomThreshold = 1;
  let bloomRadius = 0.6;

  let tone = toneUniforms();
  let hdrOutputRequested = false;
  let hdrOutputActive = false;
  let output: DisplayChannel = 'final';
  let aovDisplayOptions: AovDisplayOptions = DEFAULT_AOV_DISPLAY;
  let shadowCatcherColor = vec3.create();
  let shadowCatcherAlpha = 1;

  let pageLeaveTime = performance.now();
  let pageInvisibleTime = 0;

  let denoisedBuffer: GPUBuffer | undefined;
  let denoisedTexture: GPUTexture | undefined;
  let reconstructedHDR: GPUTexture | undefined;
  let denoisedDisplayLinear = false;
  let denoisedHDR = false;
  let denoisedOIDNScene = false;
  let activeCustomController: AbortController | undefined;
  let jnlmPass: WGPUJNLMDenoisePass | undefined;
  let denoiseGeneration = 0;
  let preserveDenoisedOutput = false;

  let activeOidnController: AbortController | undefined;

  function cancelDenoise() {
    activeCustomController?.abort(); activeCustomController = undefined;
    denoiseGeneration++;
    activeOidnController?.abort();
    activeOidnController = undefined;
  }

  const ctx = surface.context;

  const timeQuery = device.features.has('timestamp-query')
    ? scratch.get('trace timing', () => {
      const query = createTimeQuery(device);
      return {
query, getMemoryBytes: () => query ? query.resolveBuffer.size + query.resultBuffer.size : 0,
        dispose() { query?.querySet.destroy(); query?.resolveBuffer.destroy(); query?.resultBuffer.destroy(); }
};
    }).query
    : undefined;
  // Upgrade verification compares graph variants by GPU time per sample. Its own small
  // pool of readback buffers keeps several readbacks in flight behind a deep queue
  // without changing the shared timing readback used for scheduling.
  const graphTimestamps = timeQuery ? scratch.get('graph verification timing', () => new GPUReadbackPool(device, 16)) : undefined;
  const tileRender = makeTileRender();
  const tileRenderWithPredict = timeQuery ? makeTileRenderWithPredict(WORKGROUP_SIZE) : undefined;
  tileRender.setDesiredMsPerTile(maxTimePerTile);
  tileRenderWithPredict?.setDesiredMsPerTile(maxTimePerTile);

  function invalidateTilePrediction() {
    tileTimingGeneration++;
    tileRenderWithPredict?.needsUpdatePredicting();
    lastGpuTraceTiming = undefined;causticBatchTimeMs=0;photonBatchTimeMs=0;
    // A changed render configuration needs fresh timing. Refresh
    // its estimator without submitting a hidden probe in that mode.
    needsUpdatePredicting = offlineSamplesPerBatch === 0;
    isPredictingFrame = false;
  }

  const zero = scratch.get('empty texture', () => {
    const texture = device.createTexture({ label: 'Shared empty image', size: { width: 1, height: 1 }, format: 'rgba8unorm', usage: GPUTextureUsage.TEXTURE_BINDING });
    return { texture, getMemoryBytes: () => 4, dispose: () => texture.destroy() };
  }).texture;
  const rayTraceOutputPass = new WGPURayTraceOutputPass(device, zero);
  const getFrameInput = (label: 'color' | 'albedo' | 'normal' | 'shadowCatcher' | 'foreground' | 'catcherBackground') =>
    rayTraceOutputPass.getOutput(label);
  let bloomPass: WGPUBloomPass | undefined;

  const rawOutputPass = scratch.get('rawOutputPass', () => new WGPUFullQuadPass('raw output', device, {
    textureWillBeRead: true,
    inputs: ['colorTex', 'coverageTex'],
    outputs: ['color'],
    uniforms: [{ label: 'flatBackgroundColor', type: 'vec4f', data: [0, 0, 0, 0] }],
    fsMain: /* wgsl */ `
var color = load_colorTex(uv, 0);
if (flatBackgroundColor.a > 0.5 && color.a > 0.0) {
  let coverage = clamp(load_coverageTex(uv, 0).a, 0.0, 1.0);
  color = vec4f(mix(flatBackgroundColor.rgb, color.rgb, coverage), color.a);
}
output.color = color;
`
  }));

  const readbackPass = scratch.get('readbackPass', () => new WGPUFullQuadPass('output readback', device, {
    textureWillBeRead: true, inputs: ['inputTex'], outputs: ['color'],
    fsMain: 'output.color = load_inputTex(uv, 0);'
  }));
  readbackPass.setOutputParams({ color: { format: 'rgba32float' } });

  let hdrPeakMeter: WGPUHDRPeakMeter | undefined;
  const getComposePass = (regional: boolean) => scratch.get(regional ? 'composePassRegion' : 'composePass',
    () => createWebGPUComposePass(device, regional));
  let composePass = getComposePass(false);
  let composeColorFormat: GPUTextureFormat = 'rgba8unorm';
  composePass.setOutputParams({
    color: {
      format: composeColorFormat
    },
    denoiseColor: { format: 'rgba32float' },
    denoiseAlbedo: { format: 'rgba8unorm' }
  });
  const compositeDenoiseDisplayPass = scratch.get('compositeDenoiseDisplayPass', () => new WGPUFullQuadPass(
    'OIDN composed display', device, {
    textureWillBeRead: true,
    fsMain: compositeDenoiseDisplayMain,
    fsDefine: linearToSrgbDefine,
    uniforms: [
      { label: 'denoisedAlpha', type: 'f32', data: 0 }
    ],
    outputs: ['color'], inputs: ['colorTex', 'composedTex']
  }
  ));
  compositeDenoiseDisplayPass.setOutputParams({ color: { format: 'rgba8unorm' } });
  const auxiliaryPassUniforms = [
    {
      label: 'imageSize',
      type: 'vec2i' as const,
      data: new Int32Array([1, 1])
    }
  ];
  const {
    albedoEncode: oidnAlbedoEncodePass,
    albedoDecode: oidnAlbedoDecodePass,
    normalSanitize: oidnNormalSanitizePass
  } = getOIDNGuidePasses(scratch, device);
  const outputPass = scratch.get('outputPass', () => new WGPUFullQuadPass('output', device, {
    fsMain: /* wgsl */ `
let colorUv = min(
  vec2i(uv2 * vec2f(colorTexRegion())),
  vec2i(colorTexRegion()) - vec2i(1)
);
var color = load_colorTex(colorUv, 0);
color = vec4(color.rgb * color.a, color.a);
output.color = color;
`,
    outputs: ['color'],
    inputs: ['colorTex']
  }));
  outputPass.setOutputParams({
    color: {
      format: 'rgba8unorm'
    }
  });

  function _present(encoder: GPUCommandEncoder, texture: GPUTexture) {
    outputPass.setRenderToScreen(
      ctx.getCurrentTexture(),
      surface.format
    );
    outputPass.createPass(encoder, {
      colorTex: texture
    });
  }

  let previewJitter: PreviewJitter | undefined;
  let skipAovs = false;

  function _updateSeed(width: number, height: number) {
    const sequenceSample = sampleCount + sampleSequenceOffset;
    // Each ray includes a .5 pixel center, so its Halton jitter in [-.5,.5)
    // becomes a sub-pixel offset in [0,1).
    const jitterX = previewJitter?.[0] ?? halton(sequenceSample, 2) - 0.5;
    const jitterY = previewJitter?.[1] ?? halton(sequenceSample, 3) - 0.5;
    rayTracePass.setJitter(jitterX / width, jitterY / height, previewJitter && execution ? execution.maxSamples : 0);
  }

  const readbacks = new MaterialReadbacks(scratch.get('material receipts', () => new GPUReadbackPool(device, materialReadbackBytes)));
  const {receipts} = readbacks;
  function sample(clear: boolean, columns: number, rows: number, x = 0, y = 0, last = true) {
    const parts = rayTracePass.materialQueue ? readbacks.tileParts(renderWidth, renderHeight, columns, rows, rayTracePass.materialStages?.stride, rayTracePass.materialQueue.size) : 1;
    rayTracePass.setSampleCount(sampleCount + sampleSequenceOffset);
    rayTracePass.setSampleSequenceOffset(sampleSequenceOffset, sqrtRoulette, execution?.volumeLightSamples, rows === 1 && parts > 1);
    _updateSeed(rasterWindow?.fullWidth ?? renderWidth, rasterWindow?.fullHeight ?? renderHeight);
    for (let i = 0; i < parts;) {
      const count = rayTracePass.graphs?.verifying ? 1 : readbacks.groupSize(parts - i);
      submitTile(clear && i === 0, [columns, rows * parts], last && i + count === parts, x, y + rows * i, rows, count);
      i += count;
    }
  }
  function submitTile(clear: boolean, tiles: [number, number], last: boolean, x: number, y: number, step: number, count: number) {
    const encoder = device.createCommandEncoder();
    const activeTimeQuery = timeQuery;
    const isUnmapped = activeTimeQuery?.resultBuffer.mapState === 'unmapped';
    // Timestamps are attributed to the graph variant that traced them (upgrade verification).
    const graphVariant = rayTracePass.graphs?.verifying ? rayTracePass.graphs.activeShaderKey : '';
    const graphTimestamp = graphVariant && activeTimeQuery ? graphTimestamps?.acquire(8) : undefined;
    const measuredCausticBatch = encodeTraceTiles(device, scratch, encoder, rayTracePass, readbacks,
      tiles, x, y, step, count, clear, last, sampleCount, activeTimeQuery?.querySet);
    sampledOutput = rayTracePass.getOutputBuffer();
    if (activeTimeQuery) {
      encoder.resolveQuerySet(
        activeTimeQuery.querySet,
        0,
        activeTimeQuery.querySet.count,
        activeTimeQuery.resolveBuffer,
        0
      );
      if (isUnmapped) {
        encoder.copyBufferToBuffer(
          activeTimeQuery.resolveBuffer,
          0,
          activeTimeQuery.resultBuffer,
          0,
          activeTimeQuery.resultBuffer.size
        );
      }
      if (graphTimestamp) encoder.copyBufferToBuffer(activeTimeQuery.resolveBuffer, 0, graphTimestamp, 0, 16);
    }

    device.queue.submit([encoder.finish()]);

    if (graphTimestamp) {
      const view = tileTimingGeneration, tileCount = tiles[0] * tiles[1];
      graphTimestamp.mapAsync(GPUMapMode.READ).then(() => {
        const times = new BigInt64Array(graphTimestamp.getMappedRange(), 0, 2);
        const ms = Number(times[1] - times[0]) / 1_000_000;
        if (!disposed && ms > 0) rayTracePass.graphs?.recordGpuSample(graphVariant, view, ms * tileCount);
      }).then(() => graphTimestamps!.release(graphTimestamp), () => graphTimestamps!.discard(graphTimestamp));
    }

    const submittedTileRenderWithPredict = tileRenderWithPredict;
    const submittedTimingGeneration = tileTimingGeneration;
    if (activeTimeQuery && isUnmapped && submittedTileRenderWithPredict) {

      const submittedTileCount = tiles[0] * tiles[1];
      diagnosticsReadbackPromise = activeTimeQuery.resultBuffer
        .mapAsync(GPUMapMode.READ).then(() => {
          const mappedRange = activeTimeQuery.resultBuffer.getMappedRange();
          const times = new BigInt64Array(mappedRange, 0, 16);
          const causticTime=(measuredCausticBatch&1)?Math.max(Number(times[3]-times[2]+times[5]-times[4])/1_000_000,0):0;
          // Independent timestamp pairs avoid Metal's cross-pass counter bug.
          const photonTime=(measuredCausticBatch&2)?Math.max(Number(times[7]-times[6]+times[9]-times[8]+times[11]-times[10]+times[13]-times[12]+times[15]-times[14])/1_000_000,0):0;
          const ptTime=Math.max(Number(times[1]-times[0])/1_000_000,0);
          // A readback may finish after scene preparation or a mode switch.
          // It must not overwrite throughput learned for the current scene.
          const timingIsCurrent =
            !disposed && submittedTimingGeneration === tileTimingGeneration &&
            !isFirstFrame;
          if (timingIsCurrent) {
            if(measuredCausticBatch&1)causticBatchTimeMs=causticTime;
            if(measuredCausticBatch&2)photonBatchTimeMs=photonTime;
            const traceTime=Math.max(ptTime+(causticBatchTimeMs+photonBatchTimeMs)/submittedTileCount,.1);
            lastGpuTraceTiming = {
              causticTimeMs:causticBatchTimeMs,photonMappingTimeMs:photonBatchTimeMs,
              photonStagesMs:(measuredCausticBatch&2)?[6,8,10,12,14].map(i=>Math.max(Number(times[i+1]-times[i])/1_000_000,0)):undefined,
              pathTracingTimeMs:ptTime,
              tileTimeMs: traceTime,
              tileTimePerSampleMs: traceTime,
              estimatedFullFrameTimeMs: traceTime * submittedTileCount,
              tileCount: submittedTileCount
            };
            submittedTileRenderWithPredict.setLastTraceTime(traceTime, tiles[0], tiles[1]);
          }
          activeTimeQuery.resultBuffer.unmap();

        }).catch(() => {
          if (activeTimeQuery.resultBuffer.mapState === 'mapped') {
            activeTimeQuery.resultBuffer.unmap();
          }
        });
    }
  }

  function clearDenoisedOutput() { denoiseValid = false; reconstructedHDR = undefined; }

  function invalidateCompositeDenoise() {
    if (!denoisedDisplayLinear) return;
    cancelDenoise();
    denoiseValid = false;
  }

  function prepareDenoisedTexture(
    encoder: GPUCommandEncoder,
    buffer: GPUBuffer | undefined,
    texture: GPUTexture | undefined
  ) {
    if (!buffer) {
      return undefined;
    }
    const conversion = scratch.get('denoised conversion', () => new WGPUScratchTexture(device));
    texture = conversion.get(renderWidth, renderHeight); conversion.setRegion(renderWidth, renderHeight);
    encoder.copyBufferToTexture(
      { buffer: buffer!, bytesPerRow: 16 * renderWidth },
      {
        texture: texture
      },
      {
        width: renderWidth,
        height: renderHeight,
        depthOrArrayLayers: 1
      }
    );
    return texture;
  }

  function copyDenoisedOutput(
    encoder: GPUCommandEncoder,
    output: OIDNWebGPUOutputData,
    target: GPUBuffer | undefined
  ) {
    const byteLength = output.width * output.height * 16;
    if (!target || target.size !== byteLength) {
      target?.destroy();
      target = device.createBuffer({
        label: 'Persistent denoised output',
        size: byteLength,
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST | GPUBufferUsage.COPY_SRC
      });
    }
    encoder.copyBufferToBuffer(output.data, 0, target, 0, byteLength);
    return target;
  }

  function prepareComposition(width = renderWidth, height = renderHeight) {
    composePass.setSize(width, height);
    composePass.setOutputParams({ color: { format: composeColorFormat }, denoiseColor: { format: 'rgba32float' }, denoiseAlbedo: { format: 'rgba8unorm' } });
    const raster = rasterWindow;
    if (raster) composePass.setUniform('rasterWindow', [raster.x, raster.fullHeight - raster.y - raster.height, raster.fullWidth, raster.fullHeight]);
    applyToneUniforms();
    composePass.setUniform('shadowCatcherColor', shadowCatcherColor);
    composePass.setUniform('shadowCatcherAlpha', shadowCatcherAlpha);
    compositeDenoiseDisplayPass.setSize(renderWidth, renderHeight);
    compositeDenoiseDisplayPass.setOutputParams({ color: { format: composeColorFormat } });
    compositeDenoiseDisplayPass.setUniform('denoisedAlpha', denoiseValid && denoisedDisplayLinear ? +rayTracePass.needsDenoiseAlpha() : 0);
  }
  function snapshotInput(encoder: GPUCommandEncoder, key: string, texture: GPUTexture, exact = false) {
    const buffer = scratch.get(key, () => new WGPUScratchBuffer(device)).get(renderWidth * renderHeight * 16, exact);
    encoder.copyTextureToBuffer({ texture }, { buffer, bytesPerRow: renderWidth * 16 }, { width: renderWidth, height: renderHeight });
    return buffer;
  }
  function copyGuide(key: string, input: GPUTexture, exact = false) {
    const pass = scratch.get(key, () => new WGPUComputePass(`${key} copy`, device, {
      inputs: ['guide'], outputs: ['color'], uniforms: auxiliaryPassUniforms,
      csMain: 'if (globalId.x >= u32(imageSize.x) || globalId.y >= u32(imageSize.y)) {return;} out_color[globalId.x + globalId.y * u32(imageSize.x)] = textureLoad(in_guide, vec2i(globalId.xy), 0);'
    }));
    pass.setOutputParams({ color: { channels: 4 } });
    pass.setSize(renderWidth, renderHeight); pass.setUniform('imageSize', [renderWidth, renderHeight]);
    const output = exact ? scratch.get(`${key} buffer`, () => new WGPUScratchBuffer(device)).get(renderWidth * renderHeight * 16, true) : undefined;
    const encoder = device.createCommandEncoder(); pass.createPass(encoder, { guide: { texture: input, channels: 4 } }, output ? {color: output} : undefined); device.queue.submit([encoder.finish()]);
    return output ?? pass.getOutput('color');
  }

  function guardedOIDNInput(temporal = false) {
    const buffers = sampledOutput ?? rayTracePass.getOutputBuffer();
    const caustic = temporal ? undefined : buffers.caustic;
    const pass = scratch.get('OIDN HDR color', () => new WGPUComputePass('OIDN HDR color', device, {
      inputs: ['resolved', 'raw', 'albedo', 'normal', 'caustic'], outputs: ['color'],
      uniforms: [...auxiliaryPassUniforms, {label: 'useCaustic', type: 'f32', data: 0},
        {label: 'sky', type: 'vec4f', data: [0, 0, 0, 0]}],
      csDefine: hdrResolveWGSL + oidnHighlightWGSL + `
fn resolveOIDNColor(at: vec2i) -> vec4f {
  let resolved = textureLoad(in_resolved, at, 0);
  if (oidnRadiancePeak(resolved.rgb) < 65504.0) { return resolved; }
  // Recover extreme samples from the full-precision accumulator before
  // limiting them. Half-float resolve can overflow before OIDN sees them.
  let index = u32(at.x + (imageSize.y - 1 - at.y) * imageSize.x);
  let color = in_raw[index];
  let total = in_normal[index].a;
  let hit = in_albedo[index].a;
  if (total <= 0.0) { return vec4f(0.0); }
  var rgb = foreground_sum(color.rgb, total, hit, sky.rgb) / select(total, hit, hit > 0.0);
  if (useCaustic > 0.0) {
    let photons = in_caustic[index];
    rgb += photons.rgb / max(photons.a, 1.0);
  }
  return vec4f(rgb, hdr_resolve_component(color.a,total,hit,1.0,false));
}`,
      csMain: `
if (any(globalId.xy >= vec2u(imageSize))) { return; }
let at = vec2i(globalId.xy);
var rgba = resolveOIDNColor(at);
if (oidnRadiancePeak(rgba.rgb) > 8.0) {
  var peak = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let neighbour = at + vec2i(x, y);
      if ((x == 0 && y == 0) || any(neighbour < vec2i(0)) || any(neighbour >= imageSize)) { continue; }
      peak = max(peak, oidnRadiancePeak(resolveOIDNColor(neighbour).rgb));
    }
  }
  rgba = vec4f(oidnHighlightLimit(rgba.rgb, peak), rgba.a);
}
out_color[globalId.x + globalId.y * u32(imageSize.x)] = rgba;
`
    }));
    pass.setOutputParams({color: {channels: 4}}); pass.setSize(renderWidth, renderHeight);
    pass.setUniform('imageSize', [renderWidth, renderHeight]);
    pass.setUniform('useCaustic', +!!caustic);
    pass.setUniform('sky', temporal ? [0, 0, 0, 0] : resolvedFlatBackground);
    // A temporal frame can compose while a render's denoise still reads its own input.
    const output = scratch.get(temporal ? 'Temporal OIDN HDR color buffer' : 'OIDN HDR color buffer', () => new WGPUScratchBuffer(device)).get(renderWidth * renderHeight * 16, true);
    const encoder = device.createCommandEncoder({label: 'Guard OIDN HDR highlights'});
    pass.createPass(encoder, {
      resolved: {texture: getFrameInput('color'), channels: 4},
      raw: {buffer: buffers.color, channels: 4}, albedo: {buffer: buffers.albedo, channels: 4},
      normal: {buffer: buffers.normal, channels: 4}, caustic: {buffer: caustic ?? buffers.color, channels: 4}
    }, {color: output});
    device.queue.submit([encoder.finish()]);
    return output;
  }

  function retainSceneDenoise(encoder: GPUCommandEncoder, filtered: GPUBuffer, original: GPUBuffer) {
    const coverage = scratch.get('custom coverage', () => new WGPUComputePass('Denoised coverage', device, {
      inputs: ['filtered', 'original'], outputs: ['color'], uniforms: auxiliaryPassUniforms,
      csMain: customDenoiseCoverageMain
    }));
    coverage.setOutputParams({color: {channels: 4}});
    coverage.setSize(renderWidth, renderHeight);
    coverage.setUniform('imageSize', [renderWidth, renderHeight]);
    coverage.createPass(encoder, {filtered: {buffer: filtered, channels: 4}, original: {buffer: original, channels: 4}});
    denoisedBuffer = copyDenoisedOutput(encoder, {data: coverage.getOutput('color'), width: renderWidth, height: renderHeight}, denoisedBuffer);
    denoisedHDR = true;
    temporalCoverageOutput = false;
    denoisedOIDNScene = false;
    denoisedDisplayLinear = false;
    denoiseValid = true;
  }

  function resolveTraceOutput(encoder: GPUCommandEncoder) {
    rayTraceOutputPass.setSampleCount(sampleCount, resolvedFlatBackground);
    rayTraceOutputPass.createPass(encoder, sampledOutput ?? rayTracePass.getOutputBuffer(), resolvedHasShadowCatcher);
  }

  function drawPostProcess(
    encoder: GPUCommandEncoder,
    _forceNeedsDenoise?: boolean,
    resolve = false
  ) {
    displayPostProcess.reset();
    if (resolve) {
      resolvedSamples = sampleCount;
      resolvedHasShadowCatcher = rayTracePass.hasShadowCatcher();
      resolvedFlatBackground = pendingFlatBackground.slice();
      if (execution?.viewportGuides && resolvedSamples > 0) {
        // The reconstructed frame is the first composition of this preview sample.
        resolveTraceOutput(encoder);
        device.queue.submit([encoder.finish()]);
        return;
      }
    }
    const reconstructed = denoiseValid && output === 'final' ? reconstructedHDR : undefined;
    composePass.setUniform('useTemporalCoverage', Number(denoiseValid && denoisedHDR && (temporalCoverageOutput || !!reconstructed)));
    composePass.setUniform('flatBackgroundColor', resolvedFlatBackground);
    const aovKind = displayAovKind(output);
    if (aovKind && sampleCount === 0) {
      if (!execution?.aovs?.includes(aovKind)) throw new Error(`AOV ${aovKind} is not enabled`);
      if (!aov.samples) return;
      finishPresentation(encoder, aov.visualize(aovKind, aovDisplayOptions, hdrOutputActive));
      return;
    }
    if (resolvedSamples < 1) return;
    prepareComposition(reconstructed?.width, reconstructed?.height);
    if (denoiseValid) denoisedTexture = reconstructed ?? prepareDenoisedTexture(
      encoder,
      denoisedBuffer,
      denoisedTexture
    );
    if (resolve) resolveTraceOutput(encoder);
    composePass.setUniform(
      'shadowCatcherEnabled',
      +resolvedHasShadowCatcher
    );

    let foregroundTexture = getFrameInput(
      resolvedHasShadowCatcher ? 'foreground' : 'color'
    );
    const colorTexture = denoiseValid && denoisedHDR && denoisedTexture ? denoisedTexture : getFrameInput('color');
    let catcherBackgroundTexture = getFrameInput('catcherBackground');
    let shadowCatcherTexture = getFrameInput('shadowCatcher');
    if (reconstructed && resolvedHasShadowCatcher && (reconstructed.width !== renderWidth || reconstructed.height !== renderHeight)) {
      const layers = scratch.get('Reconstructed HDR layers', () => createReconstructedLayersPass(device));
      layers.setSize(reconstructed.width, reconstructed.height);
      displayTrace?.push('CorrectLayers:SceneLinear');
      layers.createPass(encoder, {originalTex: getFrameInput('color'), filteredTex: reconstructed,
        foregroundTex: foregroundTexture, backgroundTex: catcherBackgroundTexture});
      foregroundTexture = layers.getOutput('foreground'); catcherBackgroundTexture = layers.getOutput('background');
      const shadow = scratch.get('Reconstructed shadow catcher', () => createReconstructedShadowPass(device));
      shadow.setSize(reconstructed.width, reconstructed.height);
      shadow.createPass(encoder, {shadowTex: shadowCatcherTexture});
      shadowCatcherTexture = shadow.getOutput('shadow');
    } else if (denoiseValid && denoisedHDR && denoisedTexture && resolvedHasShadowCatcher) {
      const layers = scratch.get('custom HDR layers', () => new WGPUFullQuadPass('Custom HDR layers', device, {
        textureWillBeRead: true,
        inputs: ['originalTex', 'filteredTex', 'foregroundTex', 'backgroundTex'],
        outputs: ['foreground', 'background'], fsMain: customDenoiseLayersMain
      }));
      layers.setOutputParams({foreground: {format: 'rgba32float'}, background: {format: 'rgba32float'}});
      layers.setSize(renderWidth, renderHeight);
      displayTrace?.push('CorrectLayers:SceneLinear');
      layers.createPass(encoder, {originalTex: getFrameInput('color'), filteredTex: denoisedTexture,
        foregroundTex: foregroundTexture, backgroundTex: catcherBackgroundTexture});
      foregroundTexture = layers.getOutput('foreground');
      catcherBackgroundTexture = layers.getOutput('background');
    }
    const bloomEnabled = bloomIntensity > 0.0;
    // Progressive accumulation refreshes bloom after every ten new samples,
    // including when several samples are resolved at once.
    const bloomState = scratch.get('bloom state', () => ({ owner: undefined as object | undefined, settings: '', dispose() { } }));
    const bloomSettings = `${bloomThreshold}/${bloomRadius}/${+(denoiseValid && denoisedHDR)}`;
    const needsUpdateBloom = bloomEnabled && sampleCount >= 10 && (sampleCount - bloomSamples >= 10 || bloomState.owner !== targetKey || bloomState.settings !== bloomSettings);
    let bloomIntensityToUpdate = bloomIntensity;
    if (needsUpdateBloom) {
      if (!bloomPass) {
        bloomPass = scratch.get('bloom', () => new WGPUBloomPass(device));
        bloomPass.setSize(renderWidth, renderHeight);
      }
      bloomPass.setSize(renderWidth, renderHeight);
      bloomState.owner = targetKey; bloomState.settings = bloomSettings; bloomSamples = sampleCount;
      bloomPass.setBrightThreshold(bloomThreshold);
      bloomPass.setRadius(bloomRadius);
      displayTrace?.push('Bloom:SceneLinear');
      bloomPass.createPass(encoder, colorTexture);
    } else if (bloomEnabled && sampleCount < 10) {
      bloomIntensityToUpdate = 0;
    }
    composePass.setUniform('bloomIntensity', bloomIntensityToUpdate);
    displayTrace?.push('Compose:DisplayLinear+DisplayEncoded');
    composePass.createPass(encoder, {
      colorTex: colorTexture,
      foregroundTex: foregroundTexture,
      catcherBackgroundTex: catcherBackgroundTexture,
      flatBackgroundMaskTex: reconstructed ?? getFrameInput('albedo'),
      shadowCatcherTex: shadowCatcherTexture,
      guideBackgroundTex: getFrameInput('catcherBackground'),
      bloomTex: bloomEnabled && bloomPass ? bloomPass.getOutput() : colorTexture
    });
    if (denoiseValid && !denoisedHDR && denoisedDisplayLinear && denoisedTexture) {
      displayTrace?.push('Encode:DisplayEncoded');
      compositeDenoiseDisplayPass.createPass(encoder, {
        colorTex: denoisedTexture,
        composedTex: composePass.getOutput('denoiseColor')
      });
    }
    let displayTexture =
      (denoiseValid && denoisedBuffer ? (denoisedHDR ? composePass.getOutput('color') : denoisedDisplayLinear
        ? compositeDenoiseDisplayPass.getOutput('color') : denoisedTexture) : undefined) ||
      composePass.getOutput('color');
    if (aovKind) {
      if (!execution?.aovs?.includes(aovKind)) throw new Error(`AOV ${aovKind} is not enabled`);
      displayTexture = aov.visualize(aovKind, aovDisplayOptions, hdrOutputActive);
    }
    finishPresentation(encoder, displayTexture, reconstructed?.width, reconstructed?.height);
  }

  function finishPresentation(encoder: GPUCommandEncoder, displayTexture: GPUTexture,
    presentationWidth = displayAovKind(output) ? displayTexture.width : renderWidth,
    presentationHeight = displayAovKind(output) ? displayTexture.height : renderHeight) {
    const activeHDRPeakMeter = hdrOutputActive
      ? (hdrPeakMeter ??= scratch.get('hdrPeak', () => new WGPUHDRPeakMeter(device)))
      : undefined;
    const hdrPeakReadbackSubmitted =
      activeHDRPeakMeter?.encode(
        encoder,
        displayTexture,
        presentationWidth,
        presentationHeight
      ) ?? false;

    if (output === 'normal' || output === 'albedo') {
      displayTrace?.push('AOV:Raw');
      displayTexture = getFrameInput(output);
    } else if (output === 'shadowCatcher') {
      displayTrace?.push('AOV:Raw');
      displayTexture = getFrameInput('shadowCatcher');
    }

    if (displayTexture.width < presentationWidth || displayTexture.height < presentationHeight) {
      readbackPass.setSize(presentationWidth, presentationHeight);
      readbackPass.createPass(encoder, { inputTex: displayTexture });
      displayTexture = readbackPass.getOutput('color');
    }
    // Keep the completed denoise visible until its replacement is ready.
    if (!(preserveDenoisedOutput && output === 'final' && !denoiseValid && presentationDenoised)) {
      const width = presentationWidth, height = presentationHeight;
      if (!presentationTexture || presentationTexture.width !== width || presentationTexture.height !== height || presentationTexture.format !== displayTexture.format) {
        const previous = presentationTexture;
        presentationTexture = device.createTexture({
label: 'Render complete image', size: { width, height }, format: displayTexture.format,
          usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC
});
        if (previous) void device.queue.onSubmittedWorkDone().catch(() => { }).then(() => previous.destroy());
      }
      encoder.copyTextureToTexture({ texture: displayTexture }, { texture: presentationTexture }, { width, height });
      presentationDenoised = output === 'final' && denoiseValid;
    }
    const commandBuffer = encoder.finish();
    device.queue.submit([commandBuffer]);
    if (hdrPeakReadbackSubmitted) {
      void activeHDRPeakMeter?.resolve();
    }
  }

  function flushPostProcess() {
    if (!postProcessPending) return;
    postProcessPending = false;
    drawPostProcess(device.createCommandEncoder(), false, true);
  }

  const aovResolution = () => execution?.aovResolution === 'display' ? {width: canvas.width, height: canvas.height} : undefined;
  const compactAov = () => !!aovResolution() && !!execution?.aovs?.every(kind => COMPACT_AOV_KINDS.includes(kind));
  // Starts or polls installation of the sampling shaders for this camera; true while any is pending.
  function compiling(camera: Camera, offline: boolean) {
    rayTracePass.setCamera(camera); aovCamera = camera;
    rayTracePass.updatePipeline(offline);
    if(graphGeneration !== (rayTracePass.graphs?.generation ?? 0)) { graphGeneration = rayTracePass.graphs?.generation ?? 0; isFirstFrame = true; }
    const pipelineError = rayTracePass.getPipelineError(); if (pipelineError) throw pipelineError;
    // Keep polling installation, but submit no offline samples with the
    // preview's temporary constants or previous graph.
    if (offline) {
      const graphs = rayTracePass.graphs;
      if (graphs.status === 'compiling') return true;
      if (graphs.status === 'failed') {
        const failure = graphs.diagnostics.find(diagnostic => diagnostic.code === 'shader-compilation');
        if (failure) throw new Error(`Material graph preparation failed: ${failure.message}`);
      }
    }
    if (rayTracePass.isCompilingShader() || !rayTracePass.isPipelineReady()) return true;
    return !skipAovs && !!execution?.aovs?.length && !rayTracePass.prepareAovs(execution.aovs, compactAov(), execution.viewportGuides);
  }

  function trace(camera: Camera, maxSamples: number) {
    applyTraceQuality();
    // A call to draw means accumulation has been invalidated. Cancel OIDN
    // before checking shader compilation: pipeline-affecting parameter changes
    // otherwise leave the previous asynchronous denoise alive while resources
    // and bind groups are being replaced.
    cancelDenoise();
    // Waiting for a shader is not an input change: this render's samples and
    // complete image stay valid, and only Render's restart discards them.
    if (compiling(camera, offlineSamplesPerBatch > 0)) return true;

    // Never expose a partly traced sample. Ignore receipts invalidated by a restart.
    if (receipts.length && !isFirstFrame) {
      const completed = readbacks.consume();
      if (completed === 'pending') return true;
      if (typeof completed !== 'number') {
        if (completed === 'invalid') rayTracePass.rejectMaterialQueue(offlineSamplesPerBatch > 0);
        isFirstFrame = true;
        return true;
      }
      if (completed) {
        sampleCount += completed;
        return finishTrace(camera, sampleCount - completed, maxSamples, offlineSamplesPerBatch === 0 && batchSamples);
      }
    }
    const resetAccumulation = isFirstFrame;
    if (resetAccumulation) {
      readbacks.reset(); aov.reset();
      postProcessPending = false;
      bloomSamples = 0;
      denoiseValid = false;
      tileTimingGeneration++;
      elapsedTileTime = undefined;
      (tileRenderWithPredict || tileRender).reset();

      isFirstFrame = false;
      sampleCount = 0;
    }

    // Keep the last completed denoise visible while a static while-converging batch
    // accumulates, including the incomplete first sample after a scene edit.
    if (!preserveDenoisedOutput || isFirstFrame) {
      clearDenoisedOutput();
    }
    if (isPredictingFrame) {
      (tileRenderWithPredict || tileRender).reset();
      isPredictingFrame = false;
    }

    // Never enter a waiting prediction state while the shared timestamp
    // buffer is still being mapped. Render normally and retry the probe at an
    // accumulation restart; a delayed probe must not discard visible samples.
    // The probe itself is also non-blocking: if readback fails or
    // is superseded, the renderer keeps using the conservative tile seed.
    if (
      offlineSamplesPerBatch === 0 &&
      resetAccumulation &&
      tileRenderWithPredict &&
      needsUpdatePredicting &&
      timeQuery?.resultBuffer.mapState === 'unmapped'
    ) {
      (tileRenderWithPredict || tileRender).reset();
      isPredictingFrame = true;
      tileRenderWithPredict.needsUpdatePredicting();
      needsUpdatePredicting = false;
    }

    const frameSampleCount = sampleCount;
    readbacks.beginBatch(frameSampleCount, rayTracePass.materialStages?.paired && (!!previewJitter || (offlineSamplesPerBatch > 1 && maxSamples > 1)), rayTracePass.materialTransmission);
    const sampleTimeMs = lastGpuTraceTiming?.estimatedFullFrameTimeMs;
    const realtime = offlineSamplesPerBatch === 0 && batchSamples;
    const realtimeBudget = Math.min(maxTimePerTile, realtimeBatchBudgetMs);
    if (realtime && !resetAccumulation && !isPredictingFrame && sampleTimeMs !== undefined &&
      traceQueue.available(realtimeBudget) < Math.min(sampleTimeMs, realtimeBudget)) return false;
    // Only batch a measured, unchanged full-frame workload. New cameras get
    // their first sample immediately; expensive samples retain tiled execution.
    const realtimeBatch = realtime && sampleCount > 0 &&
      !resetAccumulation && !isPredictingFrame && lastGpuTraceTiming?.tileCount === 1 && sampleTimeMs !== undefined &&
      sampleTimeMs <= realtimeBudget / 2;
    const realtimeSamples = realtimeBatch
      ? Math.min(64, Math.floor(traceQueue.available(realtimeBudget) / sampleTimeMs!)) : 1;
    if (realtimeBatch && realtimeSamples === 0) return false;
    const batchStarted = performance.now();
    _startRecordFrameTime(!resetAccumulation);
    const renderSampleTarget = maxSamples;
    const batchTarget = Math.min(
      renderSampleTarget,
      sampleCount + (offlineSamplesPerBatch > 0 ? offlineSamplesPerBatch : realtimeSamples)
    );
    do {
      let {
        xIndex,
        yIndex,
        columns,
        rows,
        isFirstTile,
        isLastTile,
        samplesPerFrame
      } = (tileRenderWithPredict || tileRender).nextTile(elapsedTileTime);

      rayTraceOutputPass.setSampleTileGrid(columns, rows);

      if ((offlineSamplesPerBatch > 0 || realtimeBatch) && columns * rows === 1) {
        samplesPerFrame = batchTarget - sampleCount;
      } else if (!batchSamples) {
        samplesPerFrame = 1;
      }

      if (columns * rows === 1) {
        let samplesSubmitted = 0;
        while (
          samplesSubmitted < samplesPerFrame &&
          sampleCount < renderSampleTarget &&
          sampleCount < batchTarget
        ) {
          sample(sampleCount === 0, 1, 1);
          sampleCount++;
          samplesSubmitted++;
          if (realtime && !isPredictingFrame && sampleTimeMs !== undefined) traceQueue.track(sampleTimeMs);
          if (realtimeBatch) {
            // Encoding many tiny samples must also leave the main thread free
            // to receive camera input. Yield before encoding another batch.
            if (performance.now() - batchStarted >= 4) break;
          }
        }
      } else {
        sample(sampleCount === 0 && isFirstTile, columns, rows, xIndex, yIndex, isLastTile);
        if (realtime && !isPredictingFrame && sampleTimeMs !== undefined) traceQueue.track(sampleTimeMs / (columns * rows));
        if (isLastTile) sampleCount++;
      }
    } while (
      offlineSamplesPerBatch > 0 &&
      sampleCount < batchTarget &&
      sampleCount < renderSampleTarget
    );
    readbacks.submitted();
    // Preserve the tile schedule. Publish the batch only after every header is verified.
    if (receipts.length) { sampleCount = frameSampleCount; return true; }
    return finishTrace(camera, frameSampleCount, maxSamples, realtime);
  }

  function finishTrace(camera: Camera, frameSampleCount: number, maxSamples: number, realtime: boolean) {
    if (isPredictingFrame) {
      // This hidden timing probe has not resolved the OIDN input textures.
      // Exclude it from progressive samples so a 1spp target cannot denoise
      // stale inputs, and clear its accumulation on the next visible sample.
      sampleCount = 0;
      return false;
    }
    rayTracePass.graphs?.recordFrame(sampleCount - frameSampleCount, sampleCount, maxSamples, tileTimingGeneration);

    if (!skipAovs && sampleCount !== frameSampleCount && execution?.aovs?.length) {
      // Display AOVs only add detail: keep the first beauty image's latency and
      // spread their full-canvas samples over frames instead of batching them.
      // The converging trace completes any remaining samples.
      const display = aovResolution();
      const aovTarget = display && sampleCount < maxSamples ? Math.min(sampleCount - 1, aov.samples + 1) : sampleCount;
      if (aovTarget > 0) rayTracePass.renderAovs(aov, camera, aovTarget, Math.min(execution.aovSamples ?? 16, display ? DISPLAY_AOV_SAMPLE_CAP : Infinity), execution.aovs, display, previewJitter, execution.viewportGuides);
    }
    if (sampleCount !== frameSampleCount && realtime && realtimeDeferPostProcess && sampleCount < maxSamples) {
      postProcessPending = true;
    } else if (sampleCount !== frameSampleCount && (!deferPostProcess || sampleCount >= maxSamples)) {
      postProcessPending = false;
      const encoder = device.createCommandEncoder();
      drawPostProcess(encoder, sampleCount >= maxSamples, true);
    }
    if (sampleCount !== frameSampleCount) {
      sampleRenderedCallback(
        sampleCount,
        frameSampleCount === 0,
        elapsedFrameTime
      );
    }

    return false;
  }

  function roundUp(a: number, b: number) {
    return Math.ceil(a / b) * b;
  }

  let rasterWindow: RasterWindow | undefined;

  function _applyRenderResolution() {
    if (!screenWidth || !screenHeight) return;
    rayTracePass.useTarget(targetKey, temporalReflections, !!execution?.viewportGuides);
    const scale = 1;
    const nextRenderWidth = roundUp(
      Math.max(1, Math.round(screenWidth * scale)),
      WEBGPU_RASTER_ALIGNMENT
    );
    const nextRenderHeight = roundUp(
      Math.max(1, Math.round(screenHeight * scale)),
      WEBGPU_RASTER_ALIGNMENT
    );
    if (nextRenderWidth === renderWidth && nextRenderHeight === renderHeight) {
      rayTracePass.setSize(nextRenderWidth, nextRenderHeight, screenWidth / screenHeight, rasterWindow);
      return;
    }

    // OIDN retains the ray-trace output textures supplied at the start of a
    // tile sequence. Stop every phase (including Promise-chained follow-ups)
    // before those textures are replaced below.
    cancelDenoise();
    // Completed OIDN buffers use the previous image dimensions. Scene edits
    // may preserve them, but a resize must not copy them with the new stride.
    // The target retains its complete presentation texture through the resize.
    clearDenoisedOutput();
    tileTimingGeneration++;
    sampledOutput = undefined;
    renderWidth = nextRenderWidth;
    renderHeight = nextRenderHeight;
    (tileRenderWithPredict || tileRender).setSize(renderWidth, renderHeight);
    // Projection follows the displayed canvas, independent of preview/texture alignment.
    rayTracePass.setSize(renderWidth, renderHeight, screenWidth / screenHeight, rasterWindow);
    rayTraceOutputPass.setSize(renderWidth, renderHeight);
    composePass.setSize(renderWidth, renderHeight);
    compositeDenoiseDisplayPass.setSize(renderWidth, renderHeight);
    bloomPass?.setSize(renderWidth, renderHeight);

    resolvedSamples = 0;
    // Resizing starts a fresh accumulation while retaining the previous presentation.
    sampleCount = 0;
    resolvedSamples = 0;
    isFirstFrame = true;
  }

  function setSize(width: number, height: number, raster?: RasterWindow) {
    if (width === screenWidth && height === screenHeight && raster === rasterWindow) {
      return;
    }
    if (!!raster !== !!rasterWindow) composePass = getComposePass(!!raster);
    rasterWindow = raster;
    screenWidth = width;
    screenHeight = height;
    invalidateTilePrediction();
    _applyRenderResolution();
    outputPass.setSize(screenWidth, screenHeight);
    isFirstFrame = true;
  }

  function synchronizeBackground(background?: SceneBackground) {
    const flatColor = Array.isArray(background) && background[3] >= 0.99999
      ? background
      : undefined;
    const flatBackgroundColor = flatColor
      ? [flatColor[0], flatColor[1], flatColor[2], 1]
      : [0, 0, 0, 0];
    pendingFlatBackground = flatBackgroundColor;
  }

  // Keep regional composition within WebGPU's 12 uniform buffers per stage.
  function packedTone() {
    return [tone.toneMappingMode, tone.vignette, tone.exposure, +hdrOutputActive];
  }

  function applyToneUniforms() {
    composePass.setUniform('toneMappingParams', packedTone());
    composePass.setUniform('colorGradingParams', [tone.contrast, tone.saturation, tone.temperature, tone.tint]);
    composePass.setUniform('agxParams', tone.agxParams);
  }

  function setToneMappingParams(params: ToneMappingParams) {
    const next = toneUniforms(params);
    if (sameToneUniforms(next, tone)) return false;
    invalidateCompositeDenoise();
    tone = next;
    applyToneUniforms();
    return true;
  }

  function setHDROutputEnabled(enabled: boolean) {
    if (enabled === hdrOutputRequested) return false;
    invalidateCompositeDenoise();
    hdrOutputRequested = enabled;
    const wasActive = hdrOutputActive;

    hdrOutputActive = enabled && surface.supportsHDR;

    const nextComposeColorFormat: GPUTextureFormat = hdrOutputActive
      ? 'rgba16float'
      : 'rgba8unorm';
    if (nextComposeColorFormat !== composeColorFormat) {
      composeColorFormat = nextComposeColorFormat;
      composePass.setOutputParams({
        color: { format: composeColorFormat },
        denoiseColor: { format: 'rgba32float' },
        denoiseAlbedo: { format: 'rgba8unorm' }
      });

    }
    if (wasActive !== hdrOutputActive) {
      hdrPeakMeter?.reset();
    }
    compositeDenoiseDisplayPass.setOutputParams({ color: { format: composeColorFormat } });
    composePass.setUniform('toneMappingParams', packedTone());
    return wasActive !== hdrOutputActive;
  }

  function _startRecordFrameTime(collectTileTiming: boolean) {
    const start = performance.now();
    const generation = tileTimingGeneration;
    const timedTileRender = tileRender;
    const scheduleFrame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame
        : (callback: FrameRequestCallback) =>
          setTimeout(
            () => callback(performance.now()),
            0
          ) as unknown as number;
    scheduleFrame(() => {
      // TODO use timestamp from requestAnimationFrame may have negative value.
      elapsedFrameTime = Math.max(
        performance.now() - start - pageInvisibleTime,
        pageInvisibleTime > 0 ? 16 : 8
      );

      pageInvisibleTime = 0;
      if (
        generation === tileTimingGeneration &&
        timedTileRender === tileRender && !isFirstFrame
      ) {
        // Without GPU timestamps, discard the draw that follows a scene
        // update instead of feeding its preparation/compilation time back.
        elapsedTileTime = collectTileTiming ? elapsedFrameTime : undefined;
      }
    });
  }
  function _onPageVisiblilityChange() {
    if (typeof document !== 'undefined' && document.hidden) {
      pageLeaveTime = performance.now();
    } else {
      pageInvisibleTime = performance.now() - pageLeaveTime;
    }
  }

  /** Runs the built-in JNLM filter on the current composed image. */
  async function performJNLMDenoise(
    denoiser: JNLMDenoiser
  ): Promise<boolean> {
    const generation = denoiseGeneration;

    const {WGPUJNLMDenoisePass} = await import('./WGPUJNLMDenoiser.js').catch(cause => {
      throw new Error('Failed to load the WebGPU JNLM denoiser.', {cause});
    });
    if (disposed || generation !== denoiseGeneration) return false;
    jnlmPass ??= scratch.get('jnlm', () => new WGPUJNLMDenoisePass(device));
    const rayBuffers = rayTracePass.getOutputBuffer();
    const encoder = device.createCommandEncoder({ label: 'JNLM denoise' });
    displayTrace?.push('Denoise:DisplayLinear');
    const output = jnlmPass.encode(encoder, {
      width: renderWidth,
      height: renderHeight,
      accumulation: rayBuffers.shadowCatcher,
      normalAccumulation: rayBuffers.normal,
      color: composePass.getOutput('denoiseColor'),
      albedo: getFrameInput('albedo'),
      normal: getFrameInput('normal'),
      shadowCatcher: getFrameInput('shadowCatcher'),
      strength: denoiser.strength,
      shape: denoiser.shape
    });
    denoisedBuffer = copyDenoisedOutput(
      encoder,
      { data: output, width: renderWidth, height: renderHeight },
      denoisedBuffer
    );
    denoisedDisplayLinear = true;
    denoiseValid = true;
    // The filter also smooths coverage, which carries catcher shadows and
    // transmissive alpha.
    compositeDenoiseDisplayPass.setUniform(
      'denoisedAlpha', +rayTracePass.needsDenoiseAlpha()
    );
    drawPostProcess(encoder, false);
    return device.queue.onSubmittedWorkDone().then(() => {
      const completed = generation === denoiseGeneration;

      return completed;
    });
  }

  function performCustomDenoise(
    denoiser: import('../Render.js').Denoiser,
    schedule: import('../Render.js').DenoiseSchedule,
    signal?: AbortSignal,
    requestedAovs: readonly import('./aov.js').AovKind[] = []
  ): Promise<boolean> {
    const generation = denoiseGeneration;
    const controller = activeCustomController = new AbortController();
    const abort = () => controller.abort();
    signal?.addEventListener('abort', abort, {once: true});
    if (signal?.aborted) abort();
    const task = (async () => {
      if (controller.signal.aborted) return false;
      const color = copyGuide('Custom HDR input', getFrameInput('color'), true);
      const width = renderWidth, height = renderHeight;
      const albedo = copyGuide('Custom albedo', getFrameInput('albedo'), true);
      const normal = copyGuide('Custom normal', getFrameInput('normal'), true);
      const output = scratch.get('Custom output', () => new WGPUScratchBuffer(device)).get(width * height * 16, true);
      const aovs=requestedAovs.length?aov.snapshot(requestedAovs):undefined;
      displayTrace?.push('Denoise:SceneLinear');
      try {await denoiser.denoise({device, width, height, color, albedo, normal, output, aovs}, {signal: controller.signal, schedule});}
      finally {if(aovs)void device.queue.onSubmittedWorkDone().catch(()=>undefined).then(()=>aov.releaseSnapshot(aovs));}
      if (controller.signal.aborted || disposed || generation !== denoiseGeneration) return false;
      const finish = device.createCommandEncoder({label: 'Custom HDR result'});
      retainSceneDenoise(finish, output, color);
      drawPostProcess(finish, false);
      await device.queue.onSubmittedWorkDone();
      return !controller.signal.aborted && !disposed && generation === denoiseGeneration;
    })();
    customJobs.add(task);
    void task.finally(() => {
      customJobs.delete(task); signal?.removeEventListener('abort', abort);
      if (activeCustomController === controller) activeCustomController = undefined;
    }).catch(() => {});
    return task;
  }

  async function captureTemporalInput(
    requestedAovs: readonly import('./aov.js').AovKind[],
    capture: (input: import('./accumulationTarget.js').TemporalCaptureInput) => Promise<void>,
    useAovRecords: boolean
  ) {
    if (disposed || !resolvedSamples) throw new Error('Temporal capture requires a complete render.');
    const captureAov = useAovRecords ? aov.viewportCapture : aov;
    if (requestedAovs.length && (captureAov.width !== renderWidth || captureAov.height !== renderHeight)) {
      throw new Error('Temporal capture requires AOVs at the render resolution.');
    }
    if (useAovRecords) {
      const records = captureAov.captureRecords();
      const specular = temporalReflections ? rayTracePass.getOutputBuffer() : undefined;
      if (specular && (!specular.reflectedRadiance || !captureAov.reflections)) {
        throw new Error('Temporal capture requires converged reflected radiance and center-ray records.');
      }
      await capture({width: renderWidth, height: renderHeight,
        color: getFrameInput('color'), albedo: getFrameInput('albedo'), normal: getFrameInput('normal'),
        records,
        flatBackground: resolvedFlatBackground[3] > 0.5,
        ...(specular ? {specular: {radiance: specular.reflectedRadiance!, albedo: specular.albedo, samples: sampleCount}} : {})});
      return;
    }
    const color = copyGuide('Temporal HDR input', getFrameInput('color'), true);
    const albedo = copyGuide('Temporal albedo input', getFrameInput('albedo'), true);
    const normal = copyGuide('Temporal normal input', getFrameInput('normal'), true);
    const output = scratch.get('Temporal capture output', () => new WGPUScratchBuffer(device)).get(renderWidth * renderHeight * 16, true);
    const aovs = requestedAovs.length ? aov.snapshot(requestedAovs) : undefined;
    try {
      const buffers = rayTracePass.getOutputBuffer();
      if (temporalReflections && (!buffers.reflectedRadiance || !aov.center || !aov.reflections)) {
        throw new Error('Temporal capture requires converged reflected radiance and center-ray records.');
      }
      const reflection = temporalReflections ? {
        radiance: buffers.reflectedRadiance!, albedo: buffers.albedo, records: aov.center!, samples: sampleCount
      } : undefined;
      await capture({device, width: renderWidth, height: renderHeight, color, albedo, normal, output, aovs,
        centerRecords: aov.primary ? aov.center : undefined, reflection});
    } finally {
      if (aovs) void device.queue.onSubmittedWorkDone().catch(() => undefined).then(() => aov.releaseSnapshot(aovs));
    }
  }

  function composeExternalDenoiseInput(input: {width: number; height: number; samples: number; color: GPUBuffer; albedo: GPUBuffer; normal: GPUBuffer}, sceneLinear = false) {
    if (disposed) throw new Error('Render target is disposed.');
    const buffers = prepareParityInput(input.width, input.height);
    const encoder = device.createCommandEncoder({label: 'External HDR composition input'});
    const bytes = input.width * input.height * 16;
    for (const key of ['color', 'albedo', 'normal'] as const) encoder.copyBufferToBuffer(input[key], 0, buffers[key], 0, bytes);
    encoder.clearBuffer(buffers.shadowCatcher);
    // Temporal samples are already foreground-only at mixed edges.
    resolvedFlatBackground = pendingFlatBackground.slice();
    finishParityInput(encoder, buffers, input.samples, false, true);
    drawPostProcess(device.createCommandEncoder());
    if (sceneLinear) {
      return {color: guardedOIDNInput(true),
        albedo: copyGuide('Temporal composed albedo', composePass.getOutput('denoiseAlbedo'), true),
        normal: copyGuide('Temporal composed normal', getFrameInput('normal'), true)};
    }
    const snapshot = device.createCommandEncoder({label: 'External HDR denoise input'});
    const color = snapshotInput(snapshot, 'Temporal composed color', composePass.getOutput('denoiseColor'), true);
    device.queue.submit([snapshot.finish()]);
    return {color, albedo: copyGuide('Temporal composed albedo', composePass.getOutput('denoiseAlbedo'), true),
      normal: copyGuide('Temporal composed normal', getFrameInput('normal'), true)};
  }

  function composeExternalHDRDenoisedOutput(input: GPUBuffer, original: GPUBuffer, output: GPUBuffer, temporalCoverage = false) {
    const encoder = device.createCommandEncoder({label: 'Temporal HDR denoise composition'});
    if (temporalCoverage) {
      denoisedBuffer = copyDenoisedOutput(encoder, {data: input, width: renderWidth, height: renderHeight}, denoisedBuffer);
      denoisedHDR = denoiseValid = temporalCoverageOutput = true;
      denoisedOIDNScene = denoisedDisplayLinear = false;
    } else retainSceneDenoise(encoder, input, original);
    drawPostProcess(encoder);
    const copy = device.createCommandEncoder({label: 'Temporal display-linear output'});
    copy.copyTextureToBuffer({texture: composePass.getOutput('denoiseColor')},
      {buffer: output, bytesPerRow: renderWidth * 16}, {width: renderWidth, height: renderHeight});
    device.queue.submit([copy.finish()]);
  }

  let temporalDecodePipeline: GPUComputePipeline | undefined;
  let temporalAdjustPipeline: GPUComputePipeline | undefined;
  let temporalFilteredBuffer: GPUBuffer | undefined;
  function setExternalDenoisedOutput(input: GPUBuffer, displayLinear: boolean, encodedCodes: boolean,
    capturedBaseline?: GPUBuffer) {
    if (disposed) throw new Error('Render target is disposed.');
    let currentBaseline: GPUBuffer | undefined;
    if (displayLinear && capturedBaseline) {
      // Temporal OIDN output already contains the capture-time display
      // composition. Apply only the change to current display effects so an
      // unchanged presentation stays byte-identical to the spatial result.
      displayTrace?.push('CapturedCompose:DisplayLinear');
      denoiseValid=false;
      drawPostProcess(device.createCommandEncoder(),false);
      currentBaseline=copyGuide('Temporal current presentation baseline',composePass.getOutput('denoiseColor'),true);
    }
    const encoder = device.createCommandEncoder({label: 'Temporal denoiser-slot output'});
    let filteredBuffer=denoisedBuffer;
    if (currentBaseline) {
      if (!temporalFilteredBuffer || temporalFilteredBuffer.size!==renderWidth*renderHeight*16) {
        temporalFilteredBuffer?.destroy(); temporalFilteredBuffer=device.createBuffer({label:'Temporal filtered presentation input',
          size:renderWidth*renderHeight*16,usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
      }
      filteredBuffer=temporalFilteredBuffer;
    }
    if (!encodedCodes) {
      filteredBuffer = copyDenoisedOutput(encoder, {data: input, width: renderWidth, height: renderHeight}, filteredBuffer);
      if (!currentBaseline) denoisedBuffer=filteredBuffer;
    } else {
      if (!filteredBuffer || filteredBuffer.size !== renderWidth * renderHeight * 16) {
        filteredBuffer?.destroy();
        filteredBuffer = device.createBuffer({label:'Persistent temporal output',size:renderWidth*renderHeight*16,
          usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
        if (currentBaseline) temporalFilteredBuffer=filteredBuffer; else denoisedBuffer=filteredBuffer;
      }
      temporalDecodePipeline ??= device.createComputePipeline({layout:'auto',compute:{module:device.createShaderModule({label:'Temporal display-code decode',code:`
        @group(0) @binding(0) var<storage,read> source:array<vec4f>;
        @group(0) @binding(1) var<storage,read_write> destination:array<vec4f>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
          if (id.x >= ${renderWidth * renderHeight}u) { return; }
          let encoded=abs(source[id.x].rgb)/255.0;
          let linear=select(pow((encoded+0.055)/1.055,vec3f(2.4)),encoded/12.92,encoded<=vec3f(0.04045));
          destination[id.x]=vec4f(sign(source[id.x].rgb)*linear,source[id.x].a/255.0);
        }`}),entryPoint:'main'}});
      const group=device.createBindGroup({layout:temporalDecodePipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:input}},{binding:1,resource:{buffer:filteredBuffer}}]});
      const pass=encoder.beginComputePass();pass.setPipeline(temporalDecodePipeline);pass.setBindGroup(0,group);
      pass.dispatchWorkgroups(Math.ceil(renderWidth*renderHeight/64));pass.end();
    }
    if (currentBaseline && capturedBaseline) {
      if (!denoisedBuffer || denoisedBuffer.size!==renderWidth*renderHeight*16) {
        denoisedBuffer?.destroy(); denoisedBuffer=device.createBuffer({label:'Temporal adjusted display-linear output',size:renderWidth*renderHeight*16,
          usage:GPUBufferUsage.STORAGE|GPUBufferUsage.COPY_SRC|GPUBufferUsage.COPY_DST});
      }
      temporalAdjustPipeline ??= device.createComputePipeline({layout:'auto',compute:{module:device.createShaderModule({label:'Temporal presentation effects',code:`
        @group(0) @binding(0) var<storage,read> filtered:array<vec4f>;
        @group(0) @binding(1) var<storage,read> captured:array<vec4f>;
        @group(0) @binding(2) var<storage,read> current:array<vec4f>;
        @group(0) @binding(3) var<storage,read_write> output:array<vec4f>;
        @compute @workgroup_size(64) fn main(@builtin(global_invocation_id) id:vec3u) {
          if(id.x>=${renderWidth*renderHeight}u){return;}
          output[id.x]=vec4f(max(filtered[id.x].rgb+current[id.x].rgb-captured[id.x].rgb,vec3f(0)),filtered[id.x].a);
        }`}),entryPoint:'main'}});
      const group=device.createBindGroup({layout:temporalAdjustPipeline.getBindGroupLayout(0),entries:[
        {binding:0,resource:{buffer:filteredBuffer!}},{binding:1,resource:{buffer:capturedBaseline}},
        {binding:2,resource:{buffer:currentBaseline}},{binding:3,resource:{buffer:denoisedBuffer}}]});
      const pass=encoder.beginComputePass();pass.setPipeline(temporalAdjustPipeline);pass.setBindGroup(0,group);
      pass.dispatchWorkgroups(Math.ceil(renderWidth*renderHeight/64));pass.end();
    }
    temporalCoverageOutput = false;
    denoisedDisplayLinear=displayLinear; denoisedHDR=!displayLinear; denoisedOIDNScene=false; denoiseValid=true;
    displayTrace?.push(displayLinear?'TemporalDenoise:DisplayLinear':'TemporalDenoise:SceneLinear');
    // Present and export will compose the installed result with current display settings.
    drawPostProcess(encoder, false);
  }

  async function performDenoise(
    attachedDenoiser: DenoiserHandle,
    alphaDenoiser: OIDNWeb | undefined,
    denoiseSchedule: 'converged' | 'progressive' | 'every-sample' = 'converged',
    signal?: AbortSignal
  ): Promise<boolean> {
    cancelDenoise();
    if (isFirstFrame || sampleCount < 1) return Promise.resolve(false);
    if (output !== 'final' && output !== 'shadow') return Promise.resolve(true);
    flushPostProcess();
    if (attachedDenoiser.kind === 'custom') return performCustomDenoise(attachedDenoiser.denoiser, denoiseSchedule, signal, attachedDenoiser.aovs);
    if (attachedDenoiser.kind === 'jnlm') {
      denoisedHDR = false;
      denoisedOIDNScene = false;
      return performJNLMDenoise(attachedDenoiser.denoiser);
    }
    const {sceneLinear, aux} = attachedDenoiser;
    const denoiser: OIDNWeb = attachedDenoiser.denoiser;
    compositeDenoiseDisplayPass.setUniform('denoisedAlpha', 0);
    const size = { width: renderWidth, height: renderHeight };
    const snapshotEncoder = device.createCommandEncoder();
    const colorInput = sceneLinear ? guardedOIDNInput() : snapshotInput(snapshotEncoder, 'OIDN color input', composePass.getOutput('denoiseColor'));
    if (!sceneLinear) device.queue.submit([snapshotEncoder.finish()]);
    for (const pass of [oidnAlbedoEncodePass, oidnAlbedoDecodePass, oidnNormalSanitizePass]) {
      pass.setSize(renderWidth, renderHeight); pass.setUniform('imageSize', [renderWidth, renderHeight]);
    }
    const controller = new AbortController();
    const runSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const runOptions = {
      ...oidnImageOptions(denoiseSchedule, attachedDenoiser.priority),
      signal: runSignal,
      scheduling: 'event-loop' as const
    };
    type AuxiliaryGuides = {
      albedo: OIDNWebGPUData;
      normal: OIDNWebGPUData;
    };

    async function denoiseAuxiliaryGuides(): Promise<
      AuxiliaryGuides | undefined
    > {
      const auxiliaryDenoisers = denoiser.auxiliaryDenoisers;
      // Prefilter sampled texture/normal detail for clean-aux weights. The
      // accumulated guides alone are not antialiased at silhouettes and
      // subpixel texture boundaries.
      if (!auxiliaryDenoisers) {
        return {
          albedo: {
            data: copyGuide('OIDN raw albedo', composePass.getOutput('denoiseAlbedo')),
            ...size
          },
          normal: {
            data: copyGuide('OIDN raw normal', getFrameInput('normal')),
            ...size
          }
        };
      }
      if (runSignal.aborted) return undefined;

      const encodeEncoder = device.createCommandEncoder();
      oidnAlbedoEncodePass.createPass(encodeEncoder, {
        albedo: {
          texture: composePass.getOutput('denoiseAlbedo'),
          channels: 4
        }
      });
      device.queue.submit([encodeEncoder.finish()]);

      const {output: albedoOutput} = await auxiliaryDenoisers.albedo.denoise({
        color: {data: oidnAlbedoEncodePass.getOutput('albedo'), ...size}
      }, runOptions);
      if (runSignal.aborted) return undefined;

      const decodeEncoder = device.createCommandEncoder();
      oidnAlbedoDecodePass.setUniform('preserveSurfaceTexture', +false);
      oidnAlbedoDecodePass.createPass(decodeEncoder, {
        albedo: { buffer: albedoOutput.data, channels: 4 },
        rawAlbedo: { texture: composePass.getOutput('denoiseAlbedo'), channels: 4 },
        rawNormal: { texture: getFrameInput('normal'), channels: 4 }
      });
      device.queue.submit([decodeEncoder.finish()]);

      const {output: normalOutput} = await auxiliaryDenoisers.normal.denoise({
        color: {data: copyGuide('OIDN raw normal', getFrameInput('normal')), ...size}
      }, runOptions);
      if (runSignal.aborted) return undefined;

      const normalEncoder = device.createCommandEncoder();
      oidnNormalSanitizePass.createPass(normalEncoder, {
        normal: { buffer: normalOutput.data, channels: 4 }
      });
      device.queue.submit([normalEncoder.finish()]);

      return {
        albedo: {
          data: oidnAlbedoDecodePass.getOutput('albedo'),
          ...size
        },
        normal: {
          data: oidnNormalSanitizePass.getOutput('normal'),
          ...size
        }
      };
    }

    // Publish partial tiles only after convergence so interactive frames
    // keep the last complete image until all tiles are ready.
    function progress(present: (output: OIDNWebGPUOutputData) => void): NonNullable<Parameters<OIDNWeb['denoise']>[1]['progress']> {
      return ({output, index, count}) => {
        if (!runSignal.aborted && (denoiseSchedule === 'converged' || index + 1 === count)) present(output);
      };
    }

    async function denoiseComposite(guides?: AuxiliaryGuides) {
      displayTrace?.push(sceneLinear ? 'Denoise:SceneLinear' : 'Denoise:DisplayLinear');
      const present = (output: OIDNWebGPUOutputData) => {
        const encoder = device.createCommandEncoder();
        if (sceneLinear) retainSceneDenoise(encoder, output.data, colorInput);
        else {
          denoisedBuffer = copyDenoisedOutput(encoder, output, denoisedBuffer);
          denoisedHDR = false;
          denoisedDisplayLinear = true;
          denoiseValid = true;
        }
        denoisedOIDNScene = sceneLinear;
        drawPostProcess(encoder, false);
      };
      const {output} = await denoiser.denoise({color: {data: colorInput, ...size}, ...guides},
        {...runOptions, progress: progress(present)});
      if (!runSignal.aborted) present(output);
    }

    async function denoiseComposed(alpha: OIDNWeb) {
      const encoder = device.createCommandEncoder();
      readbackPass.setSize(renderWidth, renderHeight);
      readbackPass.createPass(encoder, { inputTex: denoisedDisplayLinear ? compositeDenoiseDisplayPass.getOutput('color') : composePass.getOutput('color') });
      const alphaInput = snapshotInput(encoder, 'OIDN alpha input', readbackPass.getOutput('color'));
      device.queue.submit([encoder.finish()]);
      const present = (output: OIDNWebGPUOutputData) => {
        const encoder = device.createCommandEncoder();
        denoisedBuffer = copyDenoisedOutput(encoder, output, denoisedBuffer);
        denoisedHDR = false;
        denoisedOIDNScene = false;
        denoisedDisplayLinear = false;
        denoiseValid = true;
        drawPostProcess(encoder, false);
      };
      const {output} = await alpha.denoise({color: {data: alphaInput, ...size}},
        {...runOptions, denoiseAlpha: true, progress: progress(present)});
      if (!runSignal.aborted) present(output);
    }

    activeOidnController = controller;
    try {
      if (runSignal.aborted) return false;
      const guides = aux === false ? undefined : await denoiseAuxiliaryGuides();
      if (runSignal.aborted) return false;
      await denoiseComposite(guides);
      if (!runSignal.aborted && alphaDenoiser && rayTracePass.needsDenoiseAlpha()) await denoiseComposed(alphaDenoiser);
      return !runSignal.aborted;
    } catch (error) {
      if (runSignal.aborted) return false;
      throw error;
    } finally {
      if (activeOidnController === controller) activeOidnController = undefined;
    }
  }
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', _onPageVisiblilityChange);
  }
  function dispose() {
    if (disposed) return;
    if (typeof document !== 'undefined') {
      document.removeEventListener(
        'visibilitychange',
        _onPageVisiblilityChange
      );
    }
    disposed = true;
    tileTimingGeneration++;
    cancelDenoise();
    // Target outputs and timestamp readbacks can still be referenced by the
    // queue. Cancel inference now; retire all GPU-owned target resources after
    // both submitted work and the pending timestamp mapping have completed.
    void Promise.all([
      device.queue.onSubmittedWorkDone().catch(() => undefined),
      diagnosticsReadbackPromise
    ]).then(() => {
      rayTracePass.releaseTarget(targetKey);
      aov.dispose();
      denoisedBuffer?.destroy();
      temporalFilteredBuffer?.destroy();
      presentationTexture?.destroy();
      displayPostProcess.dispose();
      rayTraceOutputPass.dispose();
    });
  }

  // Keep tracing quality out of presentation: an old fallback must not
  // invalidate a new caustic pipeline while it is compiling.
  function applyTraceQuality() {
    if (execution) {
      rayTracePass.setQuality(execution);
      rayTracePass.setBevelSamples(execution.bevelSamples);
      rayTracePass.setAlphaBlendStrategy(execution.alphaBlendStrategy);
      rayTracePass.setSamplingPattern(execution.samplingPattern, execution.maxSamples);
    }
  }

  function activate() {
    rayTracePass.useTarget(targetKey, temporalReflections, !!execution?.viewportGuides);
    if (renderWidth && renderHeight) rayTracePass.setSize(renderWidth, renderHeight, screenWidth / screenHeight, rasterWindow);
    if (execution) {
      rayTracePass.setClamping(execution.clamping);
      rayTracePass.setTransmissiveOutputAlphaMin(execution.transmissiveOutputAlphaMin);
      rayTracePass.setReflectedMetalGuides(!!execution.reflectedMetalGuides);
    }
  }

  function prepareParityInput(width: number, height: number) {
    cancelDenoise(); clearDenoisedOutput();
    setSize(width, height);
    rayTracePass.useTarget(targetKey, temporalReflections, !!execution?.viewportGuides);
    rayTracePass.setSize(renderWidth, renderHeight, screenWidth / screenHeight, rasterWindow);
    return sampledOutput = rayTracePass.getOutputBuffer();
  }

  function finishParityInput(encoder: GPUCommandEncoder, buffers: ReturnType<typeof prepareParityInput>, samples: number, catcher: boolean, foreground = false) {
    sampleCount = resolvedSamples = samples;
    resolvedHasShadowCatcher = catcher;
    isFirstFrame = false; postProcessPending = false; bloomSamples = 0;
    rayTraceOutputPass.setSampleCount(sampleCount, foreground ? undefined : resolvedFlatBackground);
    rayTraceOutputPass.setSampleTileGrid(1, 1);
    rayTraceOutputPass.createPass(encoder, buffers, resolvedHasShadowCatcher);
    device.queue.submit([encoder.finish()]);
  }

  return {
    setTemporalReflections(enabled) {
      if (temporalReflections !== enabled) { aov.reset(); invalidateTilePrediction(); }
      temporalReflections = enabled;
    },
    captureTemporalInput,
    composeExternalDenoiseInput,
    composeExternalHDRDenoisedOutput,
    setExternalDenoisedOutput,
    setReconstructedHDR(texture) {
      if (rasterWindow) throw new Error('HDR reconstruction requires a full frame.');
      reconstructedHDR = texture;
      denoiseValid = denoisedHDR = true;
      denoisedDisplayLinear = denoisedOIDNScene = false;
      displayTrace?.push('TemporalDenoise:SceneLinear');
    },
    invalidateTiming: invalidateTilePrediction,
    invalidateDenoisedOutput() { cancelDenoise(); clearDenoisedOutput(); preserveDenoisedOutput = false; },
    configure(settings: TraceSettings) {
      const timingKeys = ['bounces', 'bevel', 'bevelSamples', 'directLightCandidates', 'volumeLightSamples', 'dispersionWavelengths', 'alphaBlendStrategy', 'samplingPattern', 'clamping', 'transmissiveOutputAlphaMin', 'caustics'] as const;
      if (!execution || timingKeys.some(key => execution![key] !== settings[key])) invalidateTilePrediction();
      if (settings.aovs?.length && (!Number.isInteger(settings.aovSamples ?? 16) || (settings.aovSamples ?? 16) < 1)) throw new RangeError('aovSamples must be a positive integer');
      const previousMask = aovMask(execution?.aovs ?? []), nextMask = aovMask(settings.aovs ?? []);
      if (execution?.viewportGuides !== settings.viewportGuides) { aov.releaseViewport(); aov.reset(); aov.history.clear(); }
      if (previousMask !== nextMask || execution?.aovSamples !== settings.aovSamples || execution?.aovResolution !== settings.aovResolution) aov.reset();
      execution = { ...settings, aovs: [...(settings.aovs ?? [])] };
      // Presentation may still name the previous preview's AOV. Drop that
      // selection before tracing with a smaller set; Display validates and
      // reapplies the current channel when the new image is presented.
      const displayedAov = displayAovKind(output);
      if (displayedAov && !settings.aovs?.includes(displayedAov)) output = 'final';
      if (previousMask && !nextMask) { aov.dispose(); aov.history.clear(); aov.width = aov.height = 0; aov.reset(); }
      maxTimePerTile = Math.max(1, settings.timeBudgetMs);
      batchSamples = settings.batchSamples;
      tileRender.setDesiredMsPerTile(maxTimePerTile);
      tileRender.setMaxTiles(settings.maxTiles);
      tileRenderWithPredict?.setDesiredMsPerTile(maxTimePerTile);
      tileRenderWithPredict?.setMaxTiles(settings.maxTiles);
    },
    synchronizeBackground,
    activate,
    canCompleteSampleWithin(timeBudgetMs: number) { return (lastGpuTraceTiming?.estimatedFullFrameTimeMs ?? elapsedFrameTime) <= timeBudgetMs; },
    // Other renders on this engine may have overwritten the shared trace uniform.
    getDirectLightCandidates() { return execution && rayTracePass.resolveDirectLightCandidates(execution.directLightCandidates); },
    setRealtimeBatchBudget(milliseconds) { realtimeBatchBudgetMs = milliseconds; },
    setRealtimeDeferPostProcess(defer) { realtimeDeferPostProcess = defer; },
    getRealtimeSampleTime() { return lastGpuTraceTiming?.estimatedFullFrameTimeMs; },
    getRealtimeTileTime() { return lastGpuTraceTiming?.tileTimePerSampleMs; },
    pendingTraceBatch() { return isFirstFrame || offlineSamplesPerBatch ? undefined : readbacks.pendingBatch; },
    pendingTraceChecks() { return isFirstFrame ? undefined : pendingMaterialChecks(receipts); },
    whenTraceAvailable() { return traceQueue.whenAvailable(); },
    get presentationComplete() { return !!presentationTexture || (!!execution?.viewportGuides && resolvedSamples > 0); },
    get presentationDenoised() { return presentationDenoised; },
    present() {
      if (!presentationTexture) return;
      surface.configure(hdrOutputActive);
      const encoder = device.createCommandEncoder({label: 'Canvas presentation'});
      outputPass.setSize(canvas.width, canvas.height);
      _present(encoder, displayPostProcess.output ?? presentationTexture);
      device.queue.submit([encoder.finish()]);
    },
    getMemory() {
      return {width: renderWidth, height: renderHeight,
        bytes: aov.bytes + rayTracePass.getTargetMemoryBytes(targetKey) + rayTraceOutputPass.getMemoryBytes() + textureBytes(presentationTexture) + displayPostProcess.getMemoryBytes() + (denoisedBuffer?.size ?? 0)
};
    },
    isFirstFrame() { return isFirstFrame; },
    setRenderFinished(finished) { rayTracePass.renderFinished(targetKey, finished); },

    restartSamples() {
      rayTracePass.renderFinished(targetKey, false);
      aov.reset();
      // Input edits reset accumulation, not learned throughput. Re-arming a
      // hidden probe here starves continuously changing scenes of visible samples.
      tileTimingGeneration++;
      cancelDenoise();
      preserveDenoisedOutput = false;
      clearDenoisedOutput();
      presentationDenoised = false;
      resolvedSamples = 0; postProcessPending = false; bloomSamples = 0;
      (tileRenderWithPredict || tileRender).reset();
      isPredictingFrame = false;
      isFirstFrame = true;
      sampleCount = 0;
    },

    getAovTexture(kind) {return execution?.aovs?.includes(kind) ? aov.texture(kind) : undefined;},
    getMeterTexture() { flushPostProcess(); return denoiseValid && denoisedHDR ? reconstructedHDR ?? denoisedTexture : getFrameInput('color'); },
    getOutputTexture(kind) {
      flushPostProcess();
      if (kind === 'hdr') return resolvedSamples > 0 ? getFrameInput('color') : undefined;
      return displayPostProcess.output ?? presentationTexture;
    },
    applyPostProcesses(passes, render, options, crop) {
      if (presentationTexture) displayPostProcess.run(presentationTexture, passes, render, canvas, options, crop);
    },
    trace,
    prepareTrace(camera) { applyTraceQuality(); return compiling(camera, true); },
    drawPostProcess() {
      const resolve = postProcessPending;
      postProcessPending = false;
      drawPostProcess(device.createCommandEncoder(), true, resolve);
    },
    performDenoise,
    cancelDenoise,
    setSize,
    setHDROutputEnabled,
    setToneMappingParams,
    async readPresentation() {
      if (!presentationTexture) throw new Error('Render has no complete image.');
      const image = displayPostProcess.output ?? presentationTexture;
      const width = image.width, height = image.height;
      const bytesPerRow = Math.ceil(width * 16 / 256) * 256;
      const buffer = device.createBuffer({ size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const encoder = device.createCommandEncoder();
      const presentationReadback=hdrOutputActive && displayAovKind(output) ? scratch.get('AOV encoded readback',()=>new WGPUFullQuadPass('AOV encoded readback',device,{textureWillBeRead:true,inputs:['inputTex'],outputs:['color'],fsMain:`let c=load_inputTex(uv,0);let rgb=select(1.055*pow(max(c.rgb,vec3f(0.0)),vec3f(1.0/2.4))-0.055,12.92*c.rgb,c.rgb<=vec3f(0.0031308));output.color=vec4f(rgb,c.a);`})) : readbackPass;
      presentationReadback.setOutputParams({color:{format:'rgba32float'}});presentationReadback.setSize(width,height);
      presentationReadback.createPass(encoder,{inputTex:image});
      encoder.copyTextureToBuffer({texture:presentationReadback.getOutput('color')},{buffer,bytesPerRow},{width,height});
      device.queue.submit([encoder.finish()]);
      try {
        await buffer.mapAsync(GPUMapMode.READ);
        const mapped = new Float32Array(buffer.getMappedRange());
        const data = new Float32Array(width * height * 4);
        for (let y = 0;y < height;y++) data.set(mapped.subarray(y * bytesPerRow / 4, y * bytesPerRow / 4 + width * 4), y * width * 4);
        return { width, height, data };
      } finally { buffer.unmap(); buffer.destroy(); }
    },
    aovReady(kind) { return !!execution?.aovs?.includes(kind) && aov.samples > 0; },
    getAovSamples() { return aov.samples; },
    restartAovs() { aov.reset(); },
    refineAovs(camera, samples = sampleCount) {
      // Completed targets and surface outputs poll deferred graph compilation. Check
      // after this update, which may request the graphs. A late installation
      // invalidates this target before its next capped sample.
      applyTraceQuality(); rayTracePass.setCamera(camera); rayTracePass.updatePipeline();
      if (graphGeneration !== (rayTracePass.graphs?.generation ?? 0)) {
        graphGeneration = rayTracePass.graphs?.generation ?? 0; isFirstFrame = true; sampleCount = 0; aov.reset(); cancelDenoise(); return false;
      }
      const pipelineError = rayTracePass.getPipelineError();
      if (pipelineError) throw pipelineError;
      // An installation can change the next request (graph features, emissive lights).
      if (rayTracePass.graphs?.status === 'compiling' || rayTracePass.isCompilingShader() || !rayTracePass.isPipelineReady()) return false;
      if (samples < 1 || !execution?.aovs?.length) return true;
      aovCamera = camera;
      return rayTracePass.renderAovs(aov, camera, samples, Math.min(execution.aovSamples ?? 16, aovResolution() ? DISPLAY_AOV_SAMPLE_CAP : Infinity), execution.aovs, aovResolution());
    },
    async readOfflineGeometry() {
      if (!aov.centerReady || !aov.primary || !aov.center) {
        throw new Error('Offline geometry requires a pixel-center surface capture.');
      }
      const staging = device.createBuffer({label: 'Offline geometry readback', size: aov.center.size,
        usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ});
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(aov.center, 0, staging, 0, staging.size);
        device.queue.submit([encoder.finish()]);
        await staging.mapAsync(GPUMapMode.READ);
        return staging.getMappedRange().slice(0);
      } finally { staging.destroy(); }
    },
    async readAov(kind) {
      if (!execution?.aovs?.includes(kind) || !aovCamera || (sampleCount < 1 && aov.samples < 1)) throw new Error('AOV output is not ready');
      for (;;) {
        if (disposed) throw new Error('AOV compilation was interrupted');
        activate();
        applyTraceQuality();
        rayTracePass.setCamera(aovCamera);
        rayTracePass.updatePipeline();
        const pipelineError = rayTracePass.getPipelineError();
        if (pipelineError) throw pipelineError;
        if (!rayTracePass.isCompilingShader() && rayTracePass.isPipelineReady() &&
          rayTracePass.renderAovs(aov, aovCamera, Math.max(sampleCount, aov.samples), Math.min(execution.aovSamples ?? 16, aovResolution() ? DISPLAY_AOV_SAMPLE_CAP : Infinity), execution.aovs, aovResolution())) break;
        // Display frames stop on a hidden page, but compilation still completes.
        await new Promise<void>(resolve => setTimeout(resolve, 16));
      }
      return aov.read(kind);
    },
    async readOutput(kind) {
      flushPostProcess();
      rawOutputPass.setUniform('flatBackgroundColor', resolvedFlatBackground);
      const width = renderWidth, height = renderHeight;
      const bytesPerRow = Math.ceil(width * 16 / 256) * 256;
      const buffer = device.createBuffer({
        size: bytesPerRow * height, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ
      });
      const encoder = device.createCommandEncoder();
      const denoised = kind === 'denoised' && denoiseValid ? denoisedBuffer : undefined;
      if (kind === 'denoised' && !denoised) kind = 'hdr';
      const pass = kind === 'hdr' ? rawOutputPass : readbackPass;
      pass.setOutputParams({ color: { format: 'rgba32float' } });
      pass.setSize(width, height);
      const composed = denoised && denoisedOIDNScene;
      if (composed) {
        readbackPass.createPass(encoder, {inputTex: composePass.getOutput('denoiseColor')});
      } else if (denoised) {
        encoder.copyBufferToBuffer(denoised, 0, buffer, 0, width * height * 16);
      } else if (kind === 'hdr') {
        rawOutputPass.createPass(encoder, { colorTex: getFrameInput('color'), coverageTex: getFrameInput('albedo') });
      } else {
        readbackPass.createPass(encoder, { inputTex: getFrameInput(kind as 'albedo' | 'normal') });
      }
      if (!denoised || composed) encoder.copyTextureToBuffer({ texture: pass.getOutput('color') }, { buffer, bytesPerRow }, { width, height, depthOrArrayLayers: 1 });
      device.queue.submit([encoder.finish()]);
      try {
        await buffer.mapAsync(GPUMapMode.READ);
        const mapped = new Float32Array(buffer.getMappedRange());
        const data = new Float32Array(width * height * 4);
        const stride = denoised && !composed ? width * 4 : bytesPerRow / 4;
        for (let y = 0;y < height;y++) data.set(mapped.subarray(y * stride, y * stride + width * 4), y * width * 4);
        return { data, width, height };
      } finally { buffer.unmap(); buffer.destroy(); }
    },

    setPreserveDenoisedOutput(preserve: boolean) {
      preserveDenoisedOutput = preserve;
    },
    setOfflineRenderOptions(options) {
      previewJitter = options.previewJitter;
      skipAovs = options.skipAovs ?? false;
      const wasOffline = offlineSamplesPerBatch > 0;
      offlineSamplesPerBatch = Math.max(0, Math.round(options.samplesPerBatch));
      deferPostProcess = options.deferPostProcess;
      sqrtRoulette = options.sqrtRoulette ?? false;
      sampleSequenceOffset = Math.max(0, Math.round(options.sampleSequenceOffset));
      if (offlineSamplesPerBatch > 0 && isPredictingFrame) {
        (tileRenderWithPredict || tileRender).reset();
        isPredictingFrame = false;
      }
      if (offlineSamplesPerBatch > 0) needsUpdatePredicting = false;
      else if (wasOffline) invalidateTilePrediction();
    },
    setVarianceMoments(enabled: boolean) {
      rayTracePass.setVarianceMoments(enabled);
    },
    setAdaptiveSamplingTargets(targets) {
      rayTracePass.setAdaptiveSamplingTargets(targets);
    },
    prepareOfflineAdaptiveSampling(options) {
      return rayTracePass.prepareOfflineAdaptiveSampling(options);
    },

    getTotalSamplesRendered() {
      return sampleCount;
    },

    /** @internal */
    _displayParity() {
      return {
        record(trace?: string[]) { displayTrace = trace; },
        load(input: DisplayParityAccumulation) {
          const buffers = prepareParityInput(input.width, input.height);
          const shadow = new Float32Array(input.width * input.height * 12);
          for (let i = 0; i < input.width * input.height; i++) {
            shadow.set(input.shadow.subarray(i * 8, i * 8 + 8), i * 12);
            shadow.set(input.moments.subarray(i * 4, i * 4 + 4), i * 12 + 8);
          }
          for (const [buffer, data] of [[buffers.color, input.color], [buffers.albedo, input.albedo],
            [buffers.normal, input.normal], [buffers.shadowCatcher, shadow]] as const) device.queue.writeBuffer(buffer, 0, data);
          finishParityInput(device.createCommandEncoder(), buffers, input.samples, input.catcher);
        },
        loadGPU(input: DisplayParityGPUAccumulation) {
          const buffers = prepareParityInput(input.width, input.height);
          const encoder = device.createCommandEncoder();
          const bytes = input.width * input.height * 16;
          for (const key of ['color', 'albedo', 'normal'] as const) {
            encoder.copyBufferToBuffer(input[key], 0, buffers[key], 0, bytes);
          }
          encoder.clearBuffer(buffers.shadowCatcher);
          finishParityInput(encoder, buffers, input.samples, false);
        },
        oidnSceneOutput: () => denoiseValid && denoisedOIDNScene ? denoisedBuffer : undefined,
        oidnInputs() {
          flushPostProcess();
          return {color: guardedOIDNInput(),
            albedo: copyGuide('Parity OIDN albedo', composePass.getOutput('denoiseAlbedo'), true),
            normal: copyGuide('Parity OIDN normal', getFrameInput('normal'), true)};
        }
      };
    },

    getDiagnostics() {
      return {
        ...rayTracePass.getDiagnostics(),
        hdrPresentation: {
          requested: hdrOutputRequested,
          active: surface.hdr,
          peakDisplayValue: surface.hdr
            ? hdrPeakMeter?.getPeakDisplayValue()
            : undefined
        },
        gpuTraceTiming: lastGpuTraceTiming
      };
    },

    async flushDiagnostics() {
      await device.queue.onSubmittedWorkDone();
      await diagnosticsReadbackPromise;
    },

    setBloomParams({ intensity, threshold, radius }) {
      const changed =
        threshold !== bloomThreshold ||
        intensity !== bloomIntensity ||
        radius !== bloomRadius;
      if (changed) invalidateCompositeDenoise();
      bloomThreshold = threshold;
      bloomIntensity = intensity;
      bloomRadius = radius;
      return changed;
    },

    setShadowCatcherParams(color: ColorRGB, alpha: number) {
      const changed =
        color[0] !== shadowCatcherColor[0] ||
        color[1] !== shadowCatcherColor[1] ||
        color[2] !== shadowCatcherColor[2] ||
        alpha !== shadowCatcherAlpha;

      if (changed) {
        vec3.copy(shadowCatcherColor, color);
        shadowCatcherAlpha = alpha;

        composePass.setUniform('shadowCatcherColor', color);
        composePass.setUniform('shadowCatcherAlpha', alpha);
      }

      return changed;
    },

    setOnSampleRendered(
      cb: (
        sampleCount: number,
        isFirstFrame: boolean,
        frameTime: number
      ) => void
    ) {
      sampleRenderedCallback = cb;
    },

    setAovDisplayOptions(options: AovDisplayOptions) { aovDisplayOptions={...options,depthRange:[...options.depthRange]}; },
    setOutput(nextOutput: DisplayChannel) {
      if (output === nextOutput) return false;
      output = nextOutput;
      return true;
    },

    dispose
  } satisfies TargetPipeline & DisplayParityTarget;
}

/** Independent render targets, without preview or presentation policy. */
export function makeWGPURenderTargets(canvas: HTMLCanvasElement | OffscreenCanvas, device: GPUDevice, options: WGPURenderingPipelineOptions = {}): RenderPipeline {
  const rayTracePass = new WGPURayTracePass(device, options.materialTextures, options.pathCompaction ? 'surface' : undefined, options.lightSampling);
  rayTracePass.shaderPrefetch = options.shaderPrefetch ?? 'off';
  const cancelPrefetch = rayTracePass.startEditingPrefetch(true);
  const traceQueue = new GPUTraceQueue(device.queue);
  const customJobs = new Set<Promise<unknown>>();
  const scratch = new ScratchPool(work => {
    // A cancelled custom filter can keep submitting GPU work until its promise settles.
    // A custom callback can dispose synchronously, before its promise is recorded.
    // Observe leases after that callback returns so its borrowed inputs stay alive.
    void Promise.resolve().then(() => Promise.allSettled([...customJobs]))
      .then(() => device.queue.onSubmittedWorkDone()).catch(() => {}).then(work);
  });
  const surface = scratch.get('canvas', () => new WGPUCanvasSurface(canvas, device, options.presentationFormat ?? navigator.gpu.getPreferredCanvasFormat()));
  const renderPipeline = makeRenderPipeline(rayTracePass, () =>
    makeWGPUAccumulationTarget(canvas, device, rayTracePass, surface, scratch, customJobs, traceQueue), scratch);
  return {
    ...renderPipeline,
    dispose() { cancelPrefetch?.(); renderPipeline.dispose(); },
    getOIDNBufferGuides: () => getOIDNGuidePasses(scratch, device, true)
  };
}
