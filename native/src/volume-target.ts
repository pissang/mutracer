import {MAX_PATH_EVENTS_NATIVE} from '../../src/renderer/pathLimits.js';
import type {SceneShader} from './scene-shader.js';
import {queryWaves, materialWaveLimit, supportsSurfaceDepth} from '../../src/renderer/continuationLayout.js';
import {CONTINUATION as V, VIEWPORT, WORD_BYTES} from './layout.js';
import {samplingPatternCode} from '../../src/renderer/sampling.js';
import type {WGPUShaderFeatures} from '../../src/renderer/wgpuShaderSource.js';

// Resolve generic requests here, after normalizing zero-density volumes.
export function volumeTarget(variants: number, constants: Record<string, boolean | number>,
  features: WGPUShaderFeatures, bounces: number, singleBox: boolean | undefined, eligible: boolean, software = false) {
  // The material queue carries its own path state and can also use the
  // single-box integrator without enabling compact path continuation.
  if (features.materialHooks?.deferred) {
    if (singleBox) constants.SINGLE_VOLUME_BOX = true;
    return V.MATERIAL;
  }
  // The compact continuation record cannot store the spatial MIS origin.
  if (!eligible || features.lightTree || constants.SPECTRAL || constants.SAMPLING_PATTERN !== samplingPatternCode('sobol')) return 0;
  const requested = variants & (V.BOX | V.COMPACT | V.COUNT | V.SURFACE | V.ON | V.PROBE);
  // Ordinary software targets never request compact continuation. The native
  // paging fixture combines two mutually exclusive modes on its test target.
  if (software && requested !== (V.SURFACE | V.PROBE)) return 0;
  const request = software ? V.SURFACE : requested;
  const probe = request === V.PROBE;
  let mode = request;
  if (probe || request === V.ON) {
    if (constants.HAS_VOLUMES && bounces !== 6) return 0;
    mode = constants.HAS_VOLUMES ? V.COMPACT : V.SURFACE;
  }
  if (mode === V.SURFACE) {
    if (constants.HAS_VOLUMES || features.hasAlpha || features.unifiedEditingQueries || !supportsSurfaceDepth(bounces)) return 0;
    features.continuation = software ? 'paged' : probe ? 'probeSurface' : 'surface';
  } else {
    if (!constants.HAS_VOLUMES || (mode !== V.BOX && mode !== V.COMPACT && mode !== V.COUNT)) return 0;
    if (singleBox) constants.SINGLE_VOLUME_BOX = true;
    else if (mode === V.BOX || !constants.HAS_VOLUME_NOISE) return 0;
    if (mode !== V.BOX) features.continuation = probe ? 'probeBox' : mode === V.COMPACT ? 'compact' : 'count';
  }
  return request;
}

export function materialLimits(scene: SceneShader, bounces: number, variants: number, stride?: number) {
  if (!stride) return;
  // The same pipeline can render with or without reflected guides. Only
  // reserve the extra lobe walks for targets that actually request them.
  const guides = !!(variants & (V.SPATIAL_GUIDES | VIEWPORT.CAPTURE_VARIANT));
  const queries = queryWaves(!!scene.graphs?.alpha || !!scene.constants.HAS_SHADOW_CATCHER);
  return {stride, queries, waves: materialWaveLimit(bounces, !!scene.constants.HAS_VOLUMES, !!scene.graphs?.opaque,
    scene.constants.HAS_VOLUMES ? scene.graphs?.volumeReplay : guides && !scene.graphs?.opaque, scene.graphs?.alpha, MAX_PATH_EVENTS_NATIVE)};
}

// Specialized packets identify the selected mode and material dispatch limits.
export function targetPacket(camera: Uint8Array, trace: ArrayBuffer, shader: Uint8Array, volume: number, limits?: {stride: number; waves: number; queries: number}) {
  const header = [volume ? V.TARGET_PACKET : 1, shader.byteLength, camera.byteLength, trace.byteLength];
  if (volume) header.push(volume, limits?.stride ?? 0, limits?.waves ?? 0);
  if (volume === V.MATERIAL) header.push(limits!.queries);
  const offset = header.length * WORD_BYTES;
  const result = new Uint8Array(offset + camera.byteLength + trace.byteLength + shader.byteLength);
  new Uint32Array(result.buffer, 0, header.length).set(header);
  result.set(camera, offset);
  result.set(new Uint8Array(trace), offset + camera.byteLength);
  result.set(shader, offset + camera.byteLength + trace.byteLength);
  return result;
}
