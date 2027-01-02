import {queuedVolumeIntegrator, volumeReplayStorage} from './volumeReplay.wgsl.js';
import {graphSlot} from '../../continuationLayout.js';
import * as tail from './continuation.wgsl.js';
import {SINGLE_SAMPLE_PREVIEW_BIT} from '../../previewJitter.js';
import {VOLUME_SAMPLES_MASK, VOLUME_SAMPLES_SHIFT} from '../../WGPUSceneFeatures.js';
import {VOLUME_GUIDE_TR_FLOOR} from '../../volumeTracking.js';
import {MAX_VOLUMES} from '../../../scene/SceneVolume.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';
import {prefixCheckpoint, prefixSave, prefixRestore, prefixRandomBindings, type PrefixBindings} from './spectralPrefix.wgsl.js';
import {volumeNoiseWgsl} from './volumeNoise.wgsl.js';
import {volumeTrackingWgsl} from './volumeTracking.wgsl.js';
import {MAX_PATH_EVENTS_NATIVE, PATH_EVENTS_PER_BOUNCE} from '../../pathLimits.js';
// Volume-only source. The no-volumes generator never includes these declarations.
export type VolumeMode = 'analytic' | 'singleBox' | 'tracking';
export interface VolumeShaderOptions {
  hasVolumes?: boolean;
  volumeMode?: VolumeMode;
}

// Both paths clip in centered coordinates, including explicit parallel slabs.
// Multiplying a zero distance by a reciprocal direction can lose boundary hits.
const boxSlabs = /* wgsl */ `  var near = ray.tMin;
  var far = maximum;
  for (var axis = 0; axis < 3; axis++) {
    if (direction[axis] == 0.0) {
      if (abs(origin[axis]) > 1.0) { return vec2f(0.0); }
    } else {
      let a = (-1.0 - origin[axis]) / direction[axis];
      let b = (1.0 - origin[axis]) / direction[axis];
      near = max(near, min(a, b)); far = min(far, max(a, b));
    }
  }
  return vec2f(near, max(near, far));
`;

const boxExtinction = /* wgsl */ `
fn volumeBoxInterval(ray: Ray, maximum: f32) -> vec2f {
  let m = rtUniform.volumeRecords[0].worldToLocal;
  let scale = vec3f(m[0].x, m[1].y, m[2].z);
  let origin = (ray.o - m[3].xyz) * scale;
  let direction = ray.d * scale;
${boxSlabs}}
fn volumeBoxDepth(span: vec2f) -> f32 {
  return rtUniform.volumeRecords[0].params.x * (span.y - span.x);
}
fn volumeTransmittance(ray: Ray, maximum: f32) -> f32 {
  return exp(-volumeBoxDepth(volumeBoxInterval(ray, maximum)));
}
`;

const analyticExtinction = /* wgsl */ `
// The fourth column stores the world center. Subtract before scaling.
fn volumeLocalPoint(volume: VolumeRecord, p: vec3f) -> vec3f {
  return (volume.worldToLocal * vec4f(p - volume.worldToLocal[3].xyz, 0.0)).xyz;
}
fn volumeInterval(ray: Ray, volume: VolumeRecord, maximum: f32) -> vec2f {
  let origin = volumeLocalPoint(volume, ray.o);
  let direction = (volume.worldToLocal * vec4f(ray.d, 0.0)).xyz;
  if (volume.params.w > 0.5) {
    let a = dot(direction, direction);
    let center = -dot(origin, direction) / a;
    let closest = origin + center * direction;
    let radius2 = (1.0 - dot(closest, closest)) / a;
    if (radius2 < 0.0 || a <= 0.0) { return vec2f(0.0); }
    let radius = sqrt(radius2);
    let near = max(ray.tMin, center - radius);
    return vec2f(near, max(near, min(maximum, center + radius)));
  }
${boxSlabs}}
// log((1-exp(-z))/z), with a series around zero. The large-z
// branch evaluates density at the denser endpoint, avoiding overflow in a.
fn volumeOpticalDepth(ray: Ray, volume: VolumeRecord, interval: vec2f) -> f32 {
  let length = interval.y - interval.x;
  let density = volume.params.x;
  if (length <= 0.0 || density <= 0.0) { return 0.0; }
  let k = volume.params.y;
  if (k == 0.0) { return density * length; }
  let s = k * ray.d.y;
  let z = s * length;
  let enterY = ray.o.y + interval.x * ray.d.y;
  var logTau: f32;
  if (abs(z) < 0.01) {
    let z2 = z * z;
    logTau = log(density) - k * (enterY - volume.params.z) + log(length) - 0.5 * z + z2 / 24.0 - z2 * z2 / 2880.0;
  } else {
    var denseY = enterY;
    if (s < 0.0) { denseY = ray.o.y + interval.y * ray.d.y; }
    logTau = log(density) - k * (denseY - volume.params.z) + log(1.0 - exp(-abs(z))) - log(abs(s));
  }
  // Targets are -log(1-u) <= 16.64; 80 is indistinguishable from opaque
  // for both event selection and float32 shadow transmittance.
  return exp(clamp(logTau, -100.0, 80.0));
}
fn volumeDistance(ray: Ray, volume: VolumeRecord, interval: vec2f, opticalTarget: f32) -> f32 {
  let density = volume.params.x;
  if (density <= 0.0) { return INF; }
  if (volume.params.y == 0.0) { return interval.x + opticalTarget / density; }
  if (opticalTarget >= volumeOpticalDepth(ray, volume, interval)) { return INF; }
  if (opticalTarget == 0.0) { return interval.x; }
  let k = volume.params.y;
  let s = k * ray.d.y;
  let logA = log(density) - k * (ray.o.y + interval.x * ray.d.y - volume.params.z);
  let logDistance = log(opticalTarget) - logA;
  if (s == 0.0) { return interval.x + exp(clamp(logDistance, -100.0, 80.0)); }
  let q = logDistance + log(abs(s));
  var length: f32;
  if (q < -5.0) {
    let u = exp(q); let signedU = select(-u, u, s > 0.0);
    length = exp(clamp(logDistance, -100.0, 80.0)) * (1.0 + signedU * 0.5 + u * u / 3.0 + signedU * u * u * 0.25);
  } else if (s > 0.0) {
    if (q >= 0.0) { return INF; }
    length = -log(1.0 - exp(q)) / s;
  } else {
    if (q > 40.0) { length = q / -s; }
    else { length = log(1.0 + exp(q)) / -s; }
  }
  return interval.x + length;
}
`;
function analyticTransmittance(tracking: boolean) {
  return /* wgsl */ `
fn ${tracking ? 'volumeMajorantTransmittance' : 'volumeTransmittance'}(ray: Ray, maximum: f32) -> f32 {
  var tau = 0.0;
  for (var i = 0; i < rtUniform.volumeCount; i++) {
    let volume = rtUniform.volumeRecords[i];
    tau += volumeOpticalDepth(ray, volume, volumeInterval(ray, volume, maximum));
  }
  return exp(-tau);
}
`;
}
export function volumeExtinctionWgsl(mode: VolumeMode, noiseMask = volumeNoiseWgsl) {
  if (mode === 'singleBox') return boxExtinction;
  const tracking = mode === 'tracking';
  return analyticExtinction + analyticTransmittance(tracking) + (tracking ? noiseMask + volumeTrackingWgsl : '');
}

export function createVolumeMediumWgsl(mode: VolumeMode = 'analytic', noiseMask = volumeNoiseWgsl) {
  if (mode === 'singleBox') return boxExtinction + /* wgsl */ `
fn volumeGuides(span: vec2f, tr: f32, outAux: ptr<function, RayTraceAuxiliary>) {
  // A positive segment participates even when exp(-tau) rounds to one.
  if (span.y <= span.x) { return; }
  (*outAux).isBlank = false;
  let albedo = (1.0 - tr) * rtUniform.volumeRecords[0].colorAnisotropy.rgb;
  (*outAux).albedo = fma(vec3f(tr), (*outAux).albedo, albedo);
  (*outAux).normal *= tr;
}
`;
  return volumeExtinctionWgsl(mode, noiseMask) + volumeSweep(mode, 'material');
}

// Integrate the first two distance moments of the first interaction. These
// are conditional on a collision in the span. Use the thin-limit series
// where subtracting nearly equal terms would lose float precision.
export function volumeMotionWgsl(mode: VolumeMode) {
  return /* wgsl */ `
fn collisionMoments(start: f32, end: f32, tau: f32) -> vec2f {
  let width = end - start;
  var mean = .5 - tau / 12.;
  var variance = 1. / 12.;
  if (tau >= .1) {
    let tr = exp(-tau);
    mean = 1. / tau - tr / (1. - tr);
    variance = 1. / (tau * tau) - tr / ((1. - tr) * (1. - tr));
  }
  let distance = start + width * mean;
  return vec2f(distance, distance * distance + width * width * variance);
}
` + (mode === 'singleBox' ? /* wgsl */ `
fn volumeMotion(ray: Ray, maximum: f32) -> vec3f {
  let span = volumeBoxInterval(ray, maximum);
  let tau = volumeBoxDepth(span);
  let opacity = 1. - exp(-tau);
  return vec3f(opacity * collisionMoments(span.x, span.y, tau), opacity);
}
` : volumeSweep(mode, 'motion'));
}

function guideModulation(guide: 'motion' | 'material') {
  if (guide === 'motion') return /* wgsl */ `
      // Freeze the density mask at the midpoint. Tracking would give motion
      // a different depth every frame even for a stationary medium.
      if (volumeModulated(volume)) {
        depth *= volumeDensityMask(ray.o + (.5 * (start + end)) * ray.d, volume);
      }`;
  return /* wgsl */ `
      // Only modulated density needs tracking. Its floor would cap the
      // optical depth of a dense homogeneous medium.
      if (volumeModulated(volume)) {
        depth = -log(max(volumeRecordTransmittance(ray, volume, vec2f(start, end), 0xb810u + u32(i) * 256u), ${VOLUME_GUIDE_TR_FLOOR}));
      }`;
}

function volumeSweep(mode: VolumeMode, guide: 'motion' | 'material') {
  const motion = guide === 'motion';
  const hasVolumeNoise = mode === 'tracking';
  return /* wgsl */ `
// Sweep the camera segment front to back. Each boundary changes the set
// of contributors. Within a span, mix overlapping media by optical depth,
// exact for homogeneous media and approximate for varying density.
${motion ? 'fn volumeMotion(ray: Ray, maximum: f32) -> vec3f' : 'fn volumeGuides(ray: Ray, maximum: f32, outAux: ptr<function, RayTraceAuxiliary>)'} {
  var intervals: array<vec2f, ${MAX_VOLUMES}>;
  var start = maximum;
  for (var i = 0; i < rtUniform.volumeCount; i++) {
    let volume = rtUniform.volumeRecords[i];
    let span = volumeInterval(ray, volume, maximum);
    if (volume.params.x > 0.0 && span.y > span.x) {
      intervals[i] = span;
      start = min(start, span.x);
    }
  }
  if (start >= maximum) { return${motion ? ' vec3f(0.)' : ''}; }
  ${motion ? 'var moments = vec2f(0.0);' : '(*outAux).isBlank = false;'}
  var tr = 1.0;${motion ? '' : `
  var albedo = vec3f(0.0);`}
  for (var step = 0; step < ${2 * MAX_VOLUMES - 1}; step++) {
    var end = maximum;
    for (var i = 0; i < rtUniform.volumeCount; i++) {
      let span = intervals[i];
      if (span.x > start) { end = min(end, span.x); }
      if (span.y > start) { end = min(end, span.y); }
    }
    var tau = 0.0;
    ${motion ? '' : 'var tint = vec3f(0.0);'}
    for (var i = 0; i < rtUniform.volumeCount; i++) {
      if (intervals[i].x > start || intervals[i].y <= start) { continue; }
      let volume = rtUniform.volumeRecords[i];
      ${hasVolumeNoise ? 'var' : 'let'} depth = volumeOpticalDepth(ray, volume, vec2f(start, end));${hasVolumeNoise ? guideModulation(guide) : ''}
      tau += depth;
      ${motion ? '' : 'tint += depth * volume.colorAnisotropy.rgb;'}
    }
    if (tau > 0.0) {
      let next = tr * exp(-tau);
      ${motion ? 'moments += (tr - next) * collisionMoments(start, end, tau);' : 'albedo += (tr - next) * (tint / tau);'}
      tr = next;
    }
    if (tr == 0.0 || end >= maximum) { break; }
    start = end;
  }
  ${motion ? 'return vec3f(moments, 1. - tr);' : `(*outAux).albedo = tr * (*outAux).albedo + albedo;
  (*outAux).normal *= tr;`}
}
`;
}

// Condition only NEE on at least one free-flight proposal. Given a proposal,
// the ordinary flight already has the desired distribution. Otherwise draw
// from that conditional distribution for lighting alone. Both cases carry
// the same probability, including when tracking rejects every proposal.
function volumeLightingWgsl(single: boolean) {
  return /* wgsl */ `
struct VolumeLighting { probability: f32, extra: bool }
fn volumeLighting(ray: Ray, maximum: f32) -> VolumeLighting {
${single ? `  let tau = volumeBoxDepth(volumeBoxInterval(ray, maximum));
  let empty = -log(1.0 - volumeFlightSample(0, false)) >= tau;` : `  var tau = 0.0;
  var empty = true;
  for (var i = 0; i < rtUniform.volumeCount; i++) {
    let volume = rtUniform.volumeRecords[i];
    let depth = volumeOpticalDepth(ray, volume, volumeInterval(ray, volume, maximum));
    tau += depth;
    if (-log(1.0 - volumeFlightSample(i, false)) < depth) { empty = false; }
  }`}
  let p = 1.0 - exp(-tau);
  return VolumeLighting(p, empty && p > 0.0 && p < 1.0);
}

fn volumeLightBudget() -> u32 {
  return (rtUniform.sceneFeatureFlags & ${VOLUME_SAMPLES_MASK}u) >> ${VOLUME_SAMPLES_SHIFT}u;
}

// Decide before shading, independently of whether this path actually scattered.
// With procedural density p bounds the probability of a real collision.
fn volumeLightSamples(p: f32) -> u32 {
  let budget = volumeLightBudget();
  if (budget != 0u) { return budget; }
  return select(1u, 2u, p >= 0.25);
}
`;
}

export function createVolumeFlightWgsl(mode: VolumeMode = 'analytic', lighting = false) {
  const single = mode === 'singleBox', hasVolumeNoise = mode === 'tracking';
  const redraw = lighting ? 'resample || (lighting.extra && remaining < 0.0)' : 'resample';
  return /* wgsl */ `
fn volumeFlightSample(i: i32, redraw: bool) -> f32 {
  // Preserve the sequential sampler's draw order on alpha continuations.
  let u = sample1D(bounceDim(BOUNCE_STRIDE - 1u - u32(i)));
  if (redraw) { return hashedSample(0xf091u + u32(i)); }
  return u;
}
${lighting ? volumeLightingWgsl(single) : ''}
// Sample to geometry. An emitter contributes exactly when the free flight
// survives to its distance. A nearer light cannot end flight for farther ones.
struct VolumeEvent { index: i32, distance: f32 }
fn sampleVolumeEvent(path: ptr<function, Path>, si: ptr<function, SurfaceInteraction>, resample: bool, trace: bool${single ? ', first: bool, cameraSpan: vec2f' : ''}${lighting ? ', lighting: VolumeLighting' : ''}) -> VolumeEvent {
  let maximum = select(INF, (*si).rayT, (*si).hit);
  let miss = VolumeEvent(-1, maximum);
  if (!trace || (*si).mediumType > 0 || (*si).volumeSuppressed) { return miss; }
  var nearest = maximum; var winner = -1;${lighting ? `
  // Concatenate optical intervals in record order to pick the first
  // nonempty record. Later records compete in world distance using
  // fresh draws because the original draws were conditioned on survival.
  var remaining = -1.0;
  if (lighting.extra) { remaining = -log(1.0 - lighting.probability * sample1D(bounceDim(MEDIUM_DISTANCE))); }` : ''}
  ${single ? '{ let i = 0;' : 'for (var i = 0; i < rtUniform.volumeCount; i++) {'}
    let volume = rtUniform.volumeRecords[i];${single ? `
    // A null sheet can advance tMin while the path is still at depth zero.
    var interval = cameraSpan;
    if (!first) { interval = volumeBoxInterval((*path).ray, maximum); }
    if (interval.y <= interval.x) { return miss; }` : `
    let interval = volumeInterval((*path).ray, volume, ${hasVolumeNoise ? 'nearest' : 'maximum'});
    if (interval.y <= interval.x || volume.params.x <= 0.0) { continue; }`}
    var u = volumeFlightSample(i, ${redraw});${lighting ? `
    if (remaining >= 0.0) {
      // Keep the conditioned draw in optical depth even for one box.
      let tau = ${single ? 'volumeBoxDepth(interval)' : 'volumeOpticalDepth((*path).ray, volume, interval)'};
      if (remaining >= tau) { ${single ? 'return miss;' : 'remaining -= tau; continue;'} }
      u = 1.0 - exp(-remaining);
      remaining = -1.0;
    }` : ''}
    ${single ? 'let candidate = interval.x + (-log(1.0 - u)) / volume.params.x;' : hasVolumeNoise ? /* wgsl */ `var candidate = volumeDistance((*path).ray, volume, interval, -log(1.0 - u));
    if (volumeModulated(volume)) { candidate = volumeDeltaDistance((*path).ray, volume, interval, u, 0xc910u + u32(i) * 256u); }` : 'let candidate = volumeDistance((*path).ray, volume, interval, -log(1.0 - u));'}
    if (candidate < interval.y && candidate < nearest) { nearest = candidate; winner = i; }
  }
  if (winner < 0) { return miss; }
  return VolumeEvent(winner, nearest);
}

// A segment ends at its first collision or the surface. Test emitters once,
// before moving the ray origin, with the same open lower bound in both cases.
fn finishVolumeSegment(path: ptr<function, Path>, si: ptr<function, SurfaceInteraction>,
    hit: VolumeEvent, resolveSurface: bool) {
  let collision = hit.index >= 0;
  if (select(resolveSurface, !(*path).fromEye, collision)) {
    accumulateAnalyticHits(path, (*si).spectralChannel, hit.distance);
    if (collision && (*path).hitLight) { (*path).abort = true; return; }
  }
  if (collision) {
    (*path).ray.o += hit.distance * (*path).ray.d;
    (*si).position = (*path).ray.o;
    // A volume event has no originating surface.
    (*si).triangleIndex = -1; (*si).instanceIndex = -1;
  }
}
`;
}

export function createVolumeWgsl(mode: VolumeMode = 'analytic', caustics = false, lighting = false) {
  return createVolumeMediumWgsl(mode) + createVolumeFlightWgsl(mode, lighting) + /* wgsl */ `
fn beginVolumeScatter(path: ptr<function, Path>, si: ptr<function, SurfaceInteraction>, winner: i32) {
  let volume = rtUniform.volumeRecords[${mode === 'singleBox' ? '0' : 'winner'}];
  (*path).beta *= volume.colorAnisotropy.rgb;
  (*path).alpha = 1.0; (*path).volumeScattered = true;
  (*path).scatteringMediumEntered = true;
  if (max(max((*path).beta.x, (*path).beta.y), (*path).beta.z) <= 0.0) { (*path).abort = true; return; }
  (*si).mediumAnisotropy = volume.colorAnisotropy.w;
${caustics ? '  causticAdvance(path, OpenPbrResolvedMaterial(), false, false);\n' : ''}}

fn finishVolumeScatter(path: ptr<function, Path>, depth: ptr<function, i32>) {
  *depth += 1;
  if (USE_RR && *depth >= RR_MAX) {
    let survival = min(1.0, max(max((*path).beta.x, (*path).beta.y), (*path).beta.z));
    if (sample1D(bounceDim(RUSSIAN_ROULETTE)) >= survival) { (*path).abort = true; }
    else { (*path).beta /= survival; }
  }
}
`;
}

// Camera query for the volume integrator, before primary guide setup. Skip
// null sheets but advance only the query lower bound: free flight still starts at
// the camera. Like the surface camera ray, the sheets are single-sided.
export function createVolumePrimaryWgsl(maxPathEvents = MAX_PATH_EVENTS_NATIVE, materialHooks: MaterialShaderHooks = {}) { return /* wgsl */ `
fn volumePrimary(ray: Ray, si: ptr<function, SurfaceInteraction>, ma: ptr<function, OpenPbrResolvedMaterial>) {
  (*si).triangleIndex = -1; (*si).instanceIndex = -1;
  var queryRay = ray;
  for (var layer = 0; layer < ${maxPathEvents}; layer++) {
${materialHooks.deferred ? `    if (graphReady) {
      layer = ${graphSlot('graphLast-1u')}.layer;
      restoreSurface(si, queryRay);
    } else {
      intersectScene(queryRay, si, 0, false, false, layer == 0);
      if (saveSurface(si,layer)) { return; }
    }` : '    intersectScene(queryRay, si, 0, false, false, layer == 0);'}
${materialHooks.deferred ? '    graphMiss = !(*si).hit;\n' : ''}    ${materialCall('ma', '(*si)', materialHooks)}${materialHooks.deferred ? '\n    graphMiss = false;' : ''}
    if (!(*si).hit || (*ma).alpha > 0.0 || !alphaCoverageMaterial((*ma).materialType, true)) { break; }
    queryRay = continueAlpha(queryRay, *si);
  }
}
`; }

// Extra draws estimate lighting only. Draw zero reaches the surface when
// the last draw was also lighting-only, without sampling free flight again.
function volumeDraws(maxPathEvents: number) {
  return /* wgsl */ `    let counter = hashedCounter;
    let bounce = samplingBounce;
    var light = VolumeLighting(1.0, false);
    var count = 1u;
    let condition = (first && cameraLighting) ||
      (previewLighting && event <= 1 && event == depth && !split && !path.volumeScattered);
    if (trace && condition && !exhausted && si.mediumType == 0 && !si.volumeSuppressed) {
      light = volumeLighting(path.ray, select(INF, si.rayT, si.hit));
      if (path.fromEye && light.probability > 0.0) { count = volumeLightSamples(light.probability); }
    }
    let weight = select(1.0, light.probability / f32(count), light.probability > 0.0);
    for (var n = select(0u, count, trace); ; n--) {
      if (n > 1u) { samplingBounce = ${maxPathEvents}u + n; }
      let draw = VolumeLighting(light.probability, n > 1u || (n > 0u && light.extra));`;
}

function volumePrimaryGuides(primaryInput: string, hasShadowCatcher: boolean) {
  return /* wgsl */ `  if (si.hit && HAS_BEVEL && rtUniform.bevel != 0 && ma.bevel > 0.0) { si.normal = getBevelNormal(si, ma.bevel); }
${primaryInput}  if (si.hit && (ma.materialType == STANDARD || ma.materialType == UNLIT)) {
    (*outAux).albedo = select(ma.baseColor, vec3f(1.0), ma.transmissionWeight > 0.5);
    (*outAux).normal = select(si.normal, -si.normal, dot(si.normal, si.position - cameraUniform.viewInv[3].xyz) > 0.0);
    si.albedoSampled = ma.transmissionWeight > 0.5;
    resetMetalGuide(outAux);
  }
  if (${hasShadowCatcher ? 'si.hit && ma.materialType == SHADOW_CATCHER' : 'false'}) {
    (*outAux).albedo = vec3f(1.0);
    (*outAux).normal = select(si.normal, -si.normal, dot(si.normal, ray.d) > 0.0);
    si.albedoSampled = true;
  }
`;
}

const replayCondition = /* wgsl */ `  // Rough surfaces/glass already have a stable fallback. Coverage paths and
  // metals that blend in their reflected guide need their ordinary
  // continuation even when a volume scatters first. The replay without
  // volumes applies the same metal guide blend as the surface integrator.
  let replayGuides = guideTr < 1.0 && si.hit && !si.albedoSampled &&
    (ma.alpha < 1.0 || metalGuideWeight(ma.specularRoughness, ma.baseMetalness) > 0.0);
`;

function volumeLightingSetup(checkpoint: boolean, shared: boolean) {
  return /* wgsl */ `
  // Independent lighting requires indexed draws and full camera coverage.
  // Preserve the single-sample preview estimator on the first reflection.
  let indexed = SAMPLING_PATTERN != 2 && !SPECTRAL;
  let opaque = si.hit && ma.alpha >= 1.0 && ma.transmissionWeight == 0.0;
  ${shared ? '' : checkpoint ? 'var ' : 'let '}previewLighting = indexed && opaque && ma.materialType == STANDARD &&
    (rtUniform.sceneFeatureFlags & ${SINGLE_SAMPLE_PREVIEW_BIT}u) != 0u;
  ${shared ? '' : 'let '}cameraLighting = indexed && volumeLightBudget() != 1u &&
    ((opaque && (ma.materialType == STANDARD || ma.materialType == UNLIT)) ||
     (!si.hit && sampleSceneBackground(ray).a >= 1.0));`;
}

export function createVolumeIntegratorWgsl(
  deterministicPrimaryAlpha: boolean, mode: VolumeMode = 'analytic', maxPathEvents = MAX_PATH_EVENTS_NATIVE,
  sharePrefix = false, materialHooks: MaterialShaderHooks = {}, primaryInput = '', radianceOutputs = false,
  diagnostics = false, continuation?: import('../../continuationLayout.js').PathContinuation, lighting = false, hasShadowCatcher = true, spectral?: boolean, lightTree = false
) {
  // Baking RGB removes a loop around the entire path and its guide replay.
  // Keep the loop when SPECTRAL is an overridable pipeline constant.
  const channels = spectral === false ? '{\n    let channel = 0;' : 'for (var channel = 0; channel < count; channel++) {';
  // A resumed box needs the original camera interval for guides. Rebuild
  // it from the saved segment end without adding fields to each hit.
  const checkpoint = !!materialHooks.deferred && lighting;
  const shared = checkpoint && !!materialHooks.sharedVolumeQuery;
  const resume = continuation !== undefined && !tail.probing(continuation);
  const singleBox = mode === 'singleBox';
  const tracking = mode === 'tracking';
  const spanArgument = singleBox ? ', cameraSpan' : resume ? ', maximum' : '';
  const spanParameter = singleBox ? ', cameraSpan: vec2f' : resume ? ', primaryMaximum: f32' : '';
  const span = shared ? 'graphCameraSpan' : 'cameraSpan';
  const guide = singleBox ? `exp(-volumeBoxDepth(${span}))` :
    tracking ? 'select(1.0, 0.0, volumeHasDensity(ray, maximum))' : 'volumeTransmittance(ray, maximum)';
  const bindings: PrefixBindings = {
    path: ['Path', 'path'], si: ['SurfaceInteraction', 'si'], ma: ['OpenPbrResolvedMaterial', 'ma'],
    aux: ['RayTraceAuxiliary', '*outAux'], depth: ['i32', 'depth'], event: ['i32', 'event'],
    primarySi: ['SurfaceInteraction', 'primarySi'], primaryMa: ['OpenPbrResolvedMaterial', 'primaryMa'],
    coverage: ['f32', 'coverage'], split: ['bool', 'split'], front: ['bool', 'front'],
    back: ['vec4f', 'back'], backAux: ['RayTraceAuxiliary', 'backAux'],
    query: ['bool', 'query'], resample: ['bool', 'resample'], skipVolume: ['bool', 'skipVolume'],
    first: ['bool', 'first'], opaque: ['bool', 'isOpaque'],
    completion: ['u32', 'completionBounce'], ...prefixRandomBindings
  };
  const activate = /* wgsl */ `spFork(&path, &si);
    primarySi.spectralChannel = spChannel; primarySi.wavelength = spWavelength;
    back = vec4f(sampling_spectral_rgb_filter(back.rgb, spChannel), back.a);`;
  const primaryGuides = volumePrimaryGuides(primaryInput, hasShadowCatcher);
  const primarySetup = /* wgsl */ `  var si: SurfaceInteraction; var ma: OpenPbrResolvedMaterial;
  var maximum = INF;
${checkpoint ? `  var guideTr:f32;${singleBox ? '\n  var cameraSpan: vec2f;' : ''}
  if (graphFast) {
    let tail = &${graphSlot('graphLast-1u', 'tails')};
    maximum = (*tail).maximum; guideTr = (*tail).path.tr;${singleBox ? '\n    cameraSpan = volumeBoxInterval(ray, maximum);' : ''}
    (*outAux).albedo = (*tail).path.albedo; (*outAux).normal = (*tail).path.normal;
  } else {
` : ''}${resume ? tail.primary(tracking) + '\n' : ''}  volumePrimary(ray, &si, &ma);${materialHooks.deferred ? `\n  if (graphSuspended) { ${checkpoint ? 'saveVolumeReplay(saved); ' : ''}return vec4f(0); }` : ''}
${primaryGuides}  if (si.hit) { maximum = si.rayT; }
${singleBox ? `  ${resume || checkpoint ? '' : 'let '}cameraSpan = volumeBoxInterval(ray, maximum);\n` : ''}  ${resume || checkpoint ? '' : 'let '}guideTr = ${guide};
${resume || checkpoint ? '  }\n' : ''}  let originalAux = *outAux;
${replayCondition}${checkpoint ? `
  graphMax = maximum; graphTr = guideTr;
  graphAlbedo = originalAux.albedo; graphNormal = originalAux.normal;
` : ''}${tail.probing(continuation) ? `
  canSuspend = !replayGuides;
  primaryTr = guideTr;
` : continuation ? `
  canSuspend = queue.resume == 0u && !replayGuides;
  primaryTr = guideTr; primaryAlbedo = originalAux.albedo; primaryNormal = originalAux.normal;
` : ''}`;
  const lightingSetup = volumeLightingSetup(checkpoint, shared);
  // Transparent camera layers advance the surface query only. Restore the
  // original ray before computing the guide transmittance and free flight.
  const cameraQuery = /* wgsl */ `      if (graphSuspended) { return vec4f(0); }
      if (first) {
        if (layer + 1 < ${maxPathEvents} && si.hit && !(ma.alpha > 0.0) && alphaCoverageMaterial(ma.materialType, true)) {
          layer++;
          path.ray = continueAlpha(path.ray, si);
          // A skipped layer counts against the camera limit only.
          step--;
          continue;
        }
        path.ray = ray;
${primaryGuides}
        let maximum = select(INF, si.rayT, si.hit);
${singleBox ? '        graphCameraSpan = volumeBoxInterval(ray, maximum);\n' : ''}        let guideTr = ${guide};
${replayCondition}
        followGuide = followGuide || replayGuides;
        graphMax = maximum; graphTr = guideTr;
        graphAlbedo = (*outAux).albedo; graphNormal = (*outAux).normal;
${lightingSetup}
      }`;
  const initial = shared ? '' : 'initialSi: SurfaceInteraction, initialMa: OpenPbrResolvedMaterial, ';
  return (shared ? '' : createVolumePrimaryWgsl(maxPathEvents, materialHooks)) +
    (checkpoint ? volumeReplayStorage : '') +
    (shared && singleBox ? 'var<private> graphCameraSpan: vec2f;\n' : '') + /* wgsl */ `
${sharePrefix ? prefixCheckpoint('spVolume', bindings) : ''}fn integrateVolumePath(uv: vec2f, ray: Ray, ${initial}traceVolume: bool${shared ? '' : spanParameter}, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
  ${shared ? `var si: SurfaceInteraction; var ma: OpenPbrResolvedMaterial;
  si.triangleIndex = -1; si.instanceIndex = -1;
  var layer = 0;` : 'var si = initialSi; var ma = initialMa;'}${sharePrefix ? /* wgsl */ `
  if (spEnabled) { si.spectralChannel = select(spChannel, 0, spActive); si.wavelength = spWavelength; }` : ''}
  var path: Path; path.ray = ray; path.beta = vec3f(1.0); path.fromEye = true;
  path.alpha = select(1.0, 0.0, rtUniform.transmissiveOutputAlphaMin < 1.0);
${radianceOutputs ? '  resetRadianceSplit();\n' : ''}  let originalPath = path;
  var primarySi = si; var primaryMa = ma;
  let originalAux = *outAux;
  var coverage = 1.0; var split = false; var front = false;
  var back: vec4f; var backAux: RayTraceAuxiliary;
  var depth = 0; var event = 0; var query = ${shared}; var resample = false;
  var skipVolume = false; var first = true;
  var isOpaque = false;${shared ? '\n  var previewLighting = false; var cameraLighting = false;' : lighting ? lightingSetup : ''}
${checkpoint ? tail.graphRestore(false, !!lightTree) : ''}${continuation ? tail.restore(continuation) + '\n' : ''}  let bounceLimit = max(rtUniform.bounces, 0);
  let limit = min(bounceLimit * ${PATH_EVENTS_PER_BOUNCE}, ${maxPathEvents});
${sharePrefix ? /* wgsl */ `  let spSlot = spCall; spCall++;
  if (spActive && spChannel > 1 && spCompleted[spSlot].ready) { return spReplay(spSlot, outAux); }
  var spResume = false; var completionBounce = 0u;
  if (spActive && spChannel > 1 && spForkCall == spSlot) {
    ${prefixRestore('spVolume', bindings)}
    spResume = true; ${activate}
  }
` : ''}  for (var step = 0; step < ${(maxPathEvents + 1) * 2 + 2}; step++) {
    let mxQuery = ${sharePrefix ? '!spResume && query' : 'query'};
${checkpoint ? `    if (mxQuery) {
      ${tail.graphQuery(shared ? 'volume' : 'secondary', !!lightTree)}
    }` : '    if (mxQuery) { intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, false); }'}
${materialHooks.graph?.precomputed !== undefined ? `    mx_vertex(mxQuery, &ma, &si, u32(depth), true);
    if (mxQuery) {${materialHooks.materialXNormals ? '\n      materialx_normal(&si);' : ''}` : `    if (mxQuery) {
${checkpoint ? '      graphMiss = !si.hit;\n' : ''}      ${materialCall('&ma', 'si', materialHooks)}${checkpoint ? '\n      graphMiss = false;' : ''}`}
${shared ? cameraQuery + ' else ' : '      '}if (event == 0 && si.hit && ma.materialType == STANDARD) {
        (*outAux).albedo = select(ma.baseColor, vec3f(1.0), ma.transmissionWeight > 0.5);
        (*outAux).normal = select(si.normal, -si.normal, dot(si.normal, si.position - cameraUniform.viewInv[3].xyz) > 0.0);
        si.albedoSampled = ma.transmissionWeight > 0.5;
        resetMetalGuide(outAux);
      }
    }
${materialHooks.deferred && !shared ? `    if (graphSuspended) { return vec4f(0); }
` : ''}    query = true;
    ${sharePrefix ? 'if (!spResume) {\n      completionBounce = samplingBounce;' : 'let completionBounce = samplingBounce;'}
    samplingBounce = u32(depth);
${sharePrefix ? '    }\n' : ''}    let trace = ${sharePrefix ? '!spResume && ' : ''}traceVolume && !skipVolume;
    skipVolume = false;
    let exhausted = event >= limit || (isOpaque && depth > bounceLimit);
${lighting ? volumeDraws(maxPathEvents) : '    loop {'}
      let hit = sampleVolumeEvent(&path, &si, resample, ${lighting ? 'n > 0u' : 'trace'}${singleBox ? `, first, ${span}` : ''}${lighting ? ', draw' : ''});
      let collision = hit.index >= 0;${checkpoint ? `
      // With indexed samples the guide and beauty walks share an exact
      // prefix. Only a collision or a changed variable draw stream before
      // the guide ends requires replay. Extra lighting draws restore both.
      if (!draw.extra && guideEnd == 0u && (collision || hashedCounter != counter)) {
        guideEnd = GUIDE_DIVERGED;
      }` : ''}
      let surface = !collision${lighting ? ' && !draw.extra' : ''};
      if (surface) {
${deterministicPrimaryAlpha ? `        if (first && path.fromEye && si.hit && alphaCoverageMaterial(ma.materialType, true) && ma.alpha < 1.0) {
          // Both coverage branches share the camera free flight.
          split = true; coverage = clamp(ma.alpha, 0.0, 1.0);
          primarySi = si; primaryMa = ma;
          si.albedoSampled = false;
          path.ray = continueAlpha(path.ray, si);
          first = false; resample = true;
          break;
        }
` : ''}        if (event == 0) { isOpaque = ma.transmissionWeight < 0.001 && ma.subsurfaceWeight < 0.001 && ma.alpha > 0.99; }
        first = false;
${hasShadowCatcher ? `        if (path.fromEye && si.hit && ma.materialType == SHADOW_CATCHER) {
          (*outAux).isShadowCatcher = true;
          (*outAux).shadowCounts = sampleShadowCatcher(si, 0, &path);
          path.li = vec3f(1.0); path.alpha = 1.0; path.abort = true;
          event++; break;
        }
` : ''}${sharePrefix ? `        if (spActive && event > 0 && ma.transmissionWeight > 0.001 && spDisperses(ma)) {
          ${prefixSave('spVolume', bindings)}
          spForkCall = spSlot; ${activate}
        }
` : ''}        if (event > 0) { samplingBounce = completionBounce; }
      }

      var flight = path; var vertex = si; var nextDepth = depth;
      finishVolumeSegment(&flight, &vertex, hit, surface && event > 0 && !(resample && path.fromEye));
      if (collision && exhausted) { flight.abort = true; }
      let scatter = collision && !flight.abort;
      if (scatter) {
${lighting ? '        if (weight < 1.0) { flight.li = vec3f(0.0); }\n' : ''}        beginVolumeScatter(&flight, &vertex, hit.index);
      } else if (surface) {
        if (event > 0) {
          var completionDepth = depth;
          completeVertex(&flight, &completionDepth, &vertex, &ma, resample);
        }
        if (event >= limit) { flight.abort = true; }
      }

      // Both event types share the same light selection, visibility and scattering site.
      if ((collision || surface) && !flight.abort) {
        var ignored = false;
        shadeVertex(uv, &flight, &nextDepth, &vertex, &ma, outAux, &ignored, isOpaque && depth > bounceLimit, collision);
        if (collision) {
          vertex.mediumAnisotropy = si.mediumAnisotropy;
          finishVolumeScatter(&flight, &nextDepth);
        } else {
          resample = ignored;${checkpoint ? `
          if (guideEnd == 0u && vertex.albedoSampled) { guideEnd = samplingBounce + 1u; }` : ''}
          if (!ignored) { nextDepth++; }${diagnostics ? '' : `
          if (!traceVolume && !SPECTRAL && ${deterministicPrimaryAlpha ? '!split && ' : ''}vertex.albedoSampled) { flight.abort = true; }`}
        }
      }
${lighting ? `      if (scatter && weight < 1.0) {
        flight.li = path.li + weight * flight.li;
      }
      if (draw.extra) {
        hashedCounter = counter; samplingBounce = bounce;
        if (!flight.hitLight) { path.li = flight.li; }
        continue;
      }
` : ''}      path = flight; si = vertex; depth = nextDepth;
      if (collision) {
        if (event == 0) { isOpaque = true; }
        first = false; resample = false;
      }
      event++;
      break;
    }
${sharePrefix ? '    spResume = false;\n' : ''}${continuation ? tail.enqueue(continuation, tracking) + '\n' : ''}    if (path.abort) {
${radianceOutputs ? '      finalizeRadianceSplit(&path, outAux);\n' : ''}      let result = vec4f(path.li, path.alpha);
      if (!split || coverage <= 0.0) { return ${sharePrefix ? 'spFinish(spSlot, result, *outAux)' : 'result'}; }
      if (front) {
        (*outAux).albedo = mix(backAux.albedo, (*outAux).albedo, coverage);
${radianceOutputs ? '        (*outAux).specularRadiance = mix(backAux.specularRadiance, (*outAux).specularRadiance, coverage);\n' : ''}        let blendedNormal = mix(backAux.normal, (*outAux).normal, coverage);
        (*outAux).normal = select(vec3f(0.0), normalize(blendedNormal), dot(blendedNormal, blendedNormal) > 1e-12);
        (*outAux).isBlank = backAux.isBlank && (*outAux).isBlank;
        (*outAux).isShadowCatcher = backAux.isShadowCatcher && (*outAux).isShadowCatcher;
        (*outAux).shadowCounts = mix(backAux.shadowCounts, (*outAux).shadowCounts, coverage);
        return ${sharePrefix ? 'spFinish(spSlot, mix(back, result, coverage), *outAux)' : 'mix(back, result, coverage)'};
      }
      back = result; backAux = *outAux;
      front = true; path = originalPath; si = primarySi; ma = primaryMa; ma.alpha = 1.0;
${radianceOutputs ? '      resetRadianceSplit();\n' : ''}      *outAux = originalAux;
      depth = 0; event = 0; query = false; resample = false; skipVolume = true;
    }
  }
  return ${sharePrefix ? 'spFinish(spSlot, vec4f(path.li, path.alpha), *outAux)' : 'vec4f(path.li, path.alpha)'};
}
fn integrator(uv: vec2f, ray: Ray, outAux: ptr<function, RayTraceAuxiliary>) -> vec4f {
${checkpoint ? queuedVolumeIntegrator(singleBox, shared ? undefined : primarySetup) : `${primarySetup}  let wavelengthSample = sample1D(CAMERA_WAVELENGTH);
  let rng = s0; let counter = hashedCounter;
  let single = rtUniform.dispersionWavelengths == 1;
  let dispersive = si.hit && ma.transmissionWeight > 0.001 && ma.transmissionDispersionScale > 0.001;
  let count = select(1, 3, SPECTRAL && !single);
  var color = vec3f(0.0); var alpha = 0.0; var guides = vec3f(0.0); var normals = vec3f(0.0);
  var allBlank = true;
  ${channels}
    var wavelengthSi = si; var wavelengthMa = ma;
    s0 = rng; hashedCounter = counter; samplingBounce = 0u;
    if (SPECTRAL && (!single || dispersive)) {
      let hero = min(i32(wavelengthSample * 3.0), 2);
      wavelengthSi.spectralChannel = select(channel, hero, single) + 1;
      wavelengthSi.wavelength = spectrumCameraWavelength(u32(wavelengthSi.spectralChannel - 1), select(wavelengthSample, fract(wavelengthSample * 3.0), single));
${sharePrefix ? /* wgsl */ `      spBegin(wavelengthSi.spectralChannel, wavelengthSi.wavelength, spDisperses(ma));
      if (spActive) { wavelengthSi.spectralChannel = 0; }
` : ''}      wavelengthMa.specularIor = sampling_cauchy_ior(wavelengthSi.wavelength, ma.specularIor, ma.transmissionDispersionScale, ma.dispersionAbbeNumber);
    }
    // Keep a single integration site. A replay contributes only the guide pair,
    // and must leave the radiance path's random stream intact.
    var traceVolume = true;
    var endRng = rng; var endCounter = counter;
    loop {
      var aux = originalAux;
      let result = integrateVolumePath(uv, ray, wavelengthSi, wavelengthMa, traceVolume${spanArgument}, &aux);
      if (!traceVolume) {
        guides += aux.albedo; normals += aux.normal;
        s0 = endRng; hashedCounter = endCounter;
        break;
      }
${materialHooks.deferred ? `      if (graphSuspended) { return vec4f(0); }\n` : ''}${resume && tracking ? '      if (suspended) { return vec4f(0.0); }\n' : ''}${radianceOutputs ? '      (*outAux).specularRadiance += aux.specularRadiance * select(1.0, 3.0, SPECTRAL && single && dispersive);\n' : ''}      color += result.rgb * select(1.0, 3.0, SPECTRAL && single && dispersive);
      alpha = max(alpha, result.a); allBlank = allBlank && aux.isBlank;
      (*outAux).isShadowCatcher = aux.isShadowCatcher; (*outAux).shadowCounts = aux.shadowCounts;
      if (!replayGuides) {
        guides += select(aux.albedo, originalAux.albedo, guideTr < 1.0);
        normals += select(aux.normal, originalAux.normal, guideTr < 1.0);
        break;
      }
      endRng = s0; endCounter = hashedCounter;
      s0 = rng; hashedCounter = counter; samplingBounce = 0u;
      traceVolume = false;
    }
  }
  (*outAux).albedo = guides / f32(count); (*outAux).normal = normals / f32(count);
  (*outAux).isBlank = allBlank;
  volumeGuides(${singleBox ? 'cameraSpan, guideTr' : 'ray, maximum'}, outAux);
  return vec4f(color, alpha);` }
}
`;
}
