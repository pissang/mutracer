import {ACTIVE_TRANSMISSION_BIT} from '../../WGPUSceneFeatures.js';
import {GUIDE_OFFSET_BINDING, guideTaskVectors} from '../../guideLayout.js';
export {queueIntegration} from './queuedGuides.wgsl.js';
import {guideTask, queuedGuides, queuedGuideEntry} from './queuedGuides.wgsl.js';
import {CONTINUATION_BINDING, graphSlot} from '../../continuationLayout.js';
import {activeCoordinates} from '../activeCoordinates.wgsl.js';
import {MAX_DENOISING_GUIDE_DEPTH} from '../../denoisingGuidePolicy.js';
import type {MaterialShaderHooks} from '../materialShaderHooks.js';
import {deferredViewportCapture, pairedViewportCapture} from './viewportGuideCapture.wgsl.js';
import {pairedGuideSamplingWgsl} from './pairedGuideSampling.wgsl.js';

export function pairedGuidesWgsl(hooks: MaterialShaderHooks, anisotropy: boolean, coat: boolean, hasSceneAlpha: boolean, split: boolean, edge: number, shared: boolean, opaqueGuides = false, viewport = false) {
  const queued = hooks.queuedPair;
  return /* wgsl */ `
${pairedGuideSamplingWgsl(anisotropy, coat, hooks, hasSceneAlpha)}
${viewport ? pairedViewportCapture + (split ? deferredViewportCapture : '') : ''}

// A zero share leaves the sampled guide intact.
struct GuidePair {
  albedo: vec3f,
  share: f32,
  normal: vec3f,
  eligible: bool,
}

// The last two vectors hold either the sampled guide or its starting ray.
// Sharp pairs can replay both branches in the existing five-vector slot.
// Modes 0 and 1 store the original coverage bit. A replay always
// starts at a fully covered camera surface.
const REPLAY_BOTH = 2u;
${queued ? queuedGuides(viewport) : guideTask}
${split ? `
${shared ? `
fn taskBase(slot: u32) -> u32 {
  let size = vec2u(rtUniform.outputSize);
  return size.x * size.y + ${guideTaskVectors}u * slot;
}
fn taskWeight(slot: u32) -> f32 { return bitcast<f32>(outRadiance[taskBase(slot) + 1u].w); }
fn clearTask(slot: u32) { outRadiance[taskBase(slot) + 1u].w = 0u; }
fn saveTask(slot: u32, t: GuideTask) {
  let i = taskBase(slot);
  outRadiance[i] = vec4u(bitcast<vec3u>(t.origin), bitcast<u32>(t.triangle));
  outRadiance[i + 1u] = bitcast<vec4u>(vec4f(t.direction, t.weight));
  outRadiance[i + 2u] = vec4u(bitcast<vec3u>(t.initialNormal), bitcast<u32>(t.instance));
  outRadiance[i + 3u] = vec4u(bitcast<vec3u>(t.normalOrOrigin), t.counter);
  outRadiance[i + 4u] = vec4u(bitcast<vec3u>(t.albedoOrDirection), t.mode);
}
fn loadTask(slot: u32) -> GuideTask {
  let i = taskBase(slot);
  let a = outRadiance[i];
  let b = outRadiance[i + 1u];
  let c = outRadiance[i + 2u];
  let d = outRadiance[i + 3u];
  let e = outRadiance[i + 4u];
  return GuideTask(bitcast<vec3f>(a.xyz), bitcast<i32>(a.w), bitcast<vec3f>(b.xyz), bitcast<f32>(b.w),
    bitcast<vec3f>(c.xyz), bitcast<i32>(c.w), bitcast<vec3f>(d.xyz), d.w, bitcast<vec3f>(e.xyz), e.w);
}
` : `
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> guideTasks: array<GuideTask>;
fn taskWeight(slot: u32) -> f32 { return guideTasks[slot].weight; }
fn clearTask(slot: u32) { guideTasks[slot].weight = 0.0; }
fn saveTask(slot: u32, t: GuideTask) { guideTasks[slot] = t; }
fn loadTask(slot: u32) -> GuideTask { return guideTasks[slot]; }
`}
@group(3) @binding(${GUIDE_OFFSET_BINDING}) var<uniform> guideOffset: vec2u;
var<private> pending: GuideTask;
// When untiled, slotId can exceed the scratch allocation. No task may
// be read, cleared or scheduled without a matching tiled guide dispatch.
fn splitGuidesActive() -> bool {
  return rtUniform.reflectedMetalGuides != 0u && (rtUniform.sceneFeatureFlags & ${ACTIVE_TRANSMISSION_BIT}u) != 0u;
}
var<private> deferGuide: bool;

fn applyGuidePair(aux: ptr<function, RayTraceAuxiliary>) {
  if ((*aux).pair.share > 0.0) { deferGuide = true; }
}` : queued ? '' : `
fn applyGuidePair(aux: ptr<function, RayTraceAuxiliary>) { combinePair(aux); }`}
fn combinePair(aux: ptr<function, RayTraceAuxiliary>) {
  let pair = (*aux).pair;
  if (!(pair.share > 0.0)) { return; }
  let n = mix((*aux).normal, pair.normal, pair.share);
  let a = mix((*aux).albedo, pair.albedo, pair.share);
  if ((dot(n, n) > 1e-8) & all(abs(n) < vec3f(3.402823e38)) & all(abs(a) < vec3f(3.402823e38))) {
    // Keep the vector length through sample accumulation.
    (*aux).normal = n;
    (*aux).albedo = a;
${viewport ? '    if (captureGuide) { mixGuideMaterial(pair.share); }' : ''}
  }
}

// No lighting, roulette or further splitting. Continue through transparent
// coverage without charging a scattering event against the guide budget.
fn walkGuide(task: GuideTask, replay: bool, extra: ptr<function, RayTraceAuxiliary>) -> bool {
  var si: SurfaceInteraction;
  si.instanceIndex = task.instance;
  si.triangleIndex = task.triangle;
  var d = select(task.direction, task.albedoOrDirection, replay);
  var trans = (task.weight > 0.0) != replay;
  var ray = makeRay(select(task.origin, task.normalOrOrigin, replay), d);
${queued ? `  if (graphReady) {
    let tail = &${graphSlot('graphLast-1u', 'tails')};
    trans = ((*tail).path.flags & 2u) != 0u;
    d = (*tail).path.direction;
    ray = makeRay((*tail).origin, d);
    loadGuideState(extra);
  }` : ''}
  for (var depth = ${queued ? 'max(1, guideDepth)' : '1'}; depth <= ${MAX_DENOISING_GUIDE_DEPTH}; depth++) {
    var ma: OpenPbrResolvedMaterial;
    let hit = traceGuideSurface(ray, &si, &ma, depth, trans);
    if (hit == GUIDE_MISS) {
      finishDenoisingGuides(&si, extra);
      return true;
    }
    if (hit != GUIDE_HIT || (ma.materialType != STANDARD && ma.materialType != UNLIT)) { return false; }
    if (updateDenoisingGuides(&si, &ma, extra, depth${opaqueGuides ? ', -ray.d' : ''})) { return true; }
    if (depth == ${MAX_DENOISING_GUIDE_DEPTH}) { return false; }
    let prepared = prepareGuideSurface(&si, &ma, ray);
    var draw = vec3f(sample2D(bounceDim(BSDF_DIRECTION)), sample1D(bounceDim(BSDF_LOBE)));
    if (task.mode == REPLAY_BOTH && sharpGuideDielectric(&si, &ma)) {
      let p = guidePairProbabilities(prepared);
      if (guidePairSupported(prepared, p)) {
        draw.z = guidePairLobeDraw(prepared, p, guideTransmissionDominates(p));
      }
    }
    if (!sampleGuideDirection(prepared, draw, &d, &trans)) { return false; }
${viewport ? `    // A second reflection needs a different virtual image. Discard this candidate.
    if (!trans) { projectInterface = 0; }
` : ''}    ray = makeRay(guideRayOrigin(si, d, ray.o, trans, ma.thinWalled), d);
  }
  return false;
}

// A negative draw keeps the beauty guide alone.
fn complementaryLobeDraw(bsdf: OpenPbrPreparedBsdf, draw: vec3f, lobe: u32, beauty: ScatteringWork) -> f32 {
  let probabilities = guidePairProbabilities(bsdf);
  let r = probabilities.x;
  let t = probabilities.y;
  let supported = guidePairSupported(bsdf, probabilities) & (draw.z < r + t);
  // Check the actual lobe as well as the nominal interval: a tiny third
  // lobe can fit within the probability sum tolerance.
  let reflected = draw.z < r;
  if (!supported | (beauty.transmission == reflected) |
      (lobe != select(u32(OPENPBR_LOBE_TRANSMISSION), u32(OPENPBR_LOBE_SPECULAR), reflected)) |
      !validGuideSample(beauty.direction, beauty.pdf, beauty.response)) { return -1.0; }

  // Preserve the actual microfacet draw. Only move the lobe draw to the
  // midpoint of the other interval. Structured samples are keyed by dimension.
  return guidePairLobeDraw(bsdf, probabilities, reflected);
}

// Run one or both lobes at the same call site. Each starts at the camera
// sample's RNG state, independently of lighting, roulette and cache exits.
fn resolveGuideTask(task: GuideTask, aux: ptr<function, RayTraceAuxiliary>) {
  let rng = s0;
  let bounce = samplingBounce;
${viewport ? '  var sampledMaterial = guideMaterial;\n' : ''}  let count = select(1u, 2u, task.mode == REPLAY_BOTH);
${queued && viewport ? `  if (graphReady) {
    let g = &${graphSlot('graphLast-1u', 'guides')};
    sampledMaterial = readReflectance((*g).sampled);
    otherMaterial = readReflectance((*g).other);
  }` : ''}
  for (var branch = ${queued ? 'guideBranch' : '0u'}; branch < count; branch++) {
    s0 = rng;
    hashedCounter = task.counter;
    samplingBounce = 0u;
    var extra: RayTraceAuxiliary;
    extra.albedo = vec3f(1.0);
    extra.normal = task.initialNormal;
    resetMetalGuide(&extra);
${viewport ? '    if (captureGuide) { guideMaterial = emptyGuideMaterial(); projectGuideBranch(task, branch != 0u); }\n' : ''}    var complete = walkGuide(task, branch != 0u, &extra);
${queued ? `    if (graphSuspended) {
      if (graphSave != 0u) {
        guideBranch = branch;
        saveGuideState(&extra);${viewport ? `
        let g = &${graphSlot('graphSave-1u', 'guides')};
        (*g).sampled = graphReflectance(sampledMaterial);
        (*g).other = graphReflectance(otherMaterial);` : ''}
      }
      return;
    }
    guideDepth = 0;` : ''}
    if (!complete && task.mode == REPLAY_BOTH && extra.guideRemain < 1.0) {
      // Keep the accumulated opaque/metal tint on an exhausted walk.
      finishGuideBlend(&extra, extra.guideOwnNormal);
      complete = true;
    }
    if (branch == 0u) {
      if (complete) {
        (*aux).pair.share = abs(task.weight);
        (*aux).pair.normal = extra.normal;
        (*aux).pair.albedo = extra.albedo;
${viewport ? '        otherMaterial = guideMaterial;' : ''}
      }
    } else if (complete) {
${viewport ? '      sampledMaterial = guideMaterial;\n' : ''}      (*aux).normal = extra.normal;
      (*aux).albedo = extra.albedo;
    } else {
      (*aux).pair.share = 0.0;
    }
  }
${viewport ? '  guideMaterial = sampledMaterial; projectInterface = 0;\n' : ''}  s0 = rng;
  hashedCounter = task.counter;
  samplingBounce = bounce;
}

fn startGuidePair(si: ptr<function, SurfaceInteraction>, eye: vec3f, bsdf: OpenPbrPreparedBsdf,
    beauty: ScatteringWork, guide: GuideStart, aux: ptr<function, RayTraceAuxiliary>) {
  let w = guidePairReflectionWeight(guidePairProbabilities(bsdf));
  var task: GuideTask;
  task.weight = select(-w, 1.0 - w, guide.transmit);
  task.origin = guideRayOrigin(*si, guide.direction, eye, guide.transmit, bsdf.material.thinWalled);
  task.instance = (*si).instanceIndex;
  task.triangle = (*si).triangleIndex;
  task.direction = guide.direction;
  task.initialNormal = (*aux).normal;
  task.counter = hashedCounter;
  var material = bsdf.material;
  if (sharpGuideSheet(si, &material)) {
    task.mode = REPLAY_BOTH;
    task.normalOrOrigin = guideRayOrigin(*si, beauty.direction, eye, beauty.transmission, true);
    task.albedoOrDirection = beauty.direction;
    (*si).albedoSampled = true;
  }
${split || queued ? `  (*aux).pair.share = abs(task.weight);
  pending = task;
  deferGuide = task.mode == REPLAY_BOTH;` : `  resolveGuideTask(task, aux);
  if (task.mode == REPLAY_BOTH) { combinePair(aux); }`}${viewport ? `
  if (captureGuide && task.mode != REPLAY_BOTH) { projectGuideBranch(task, true); }` : ''}
}
${queued === 'split' ? queuedGuideEntry(edge, viewport) : split ? `@compute @workgroup_size(${edge},${edge},1)
fn pairedGuide(${guideEntry(edge, true)}
  let outputSize = rtUniform.outputSize;
  let scaleOffset = rtUniform.scaleOffset;
  ${activeCoordinates(edge)}
  if (any(coord >= vec2u(outputSize))) { return; }
  let idx = coord.x + coord.y * u32(outputSize.x);
  if (taskWeight(slotId) == 0.0) { return; }
  let task = loadTask(slotId);
  rasterIndex = idx;
  samplingPixel = rasterPixel(coord);
  pixelSampleIndex = u32(outNormal[idx].a) + rtUniform.sampleSequenceOffset - u32(rtUniform.varianceMoments != 0);
  samplingBounce = 0u;
  var aux: RayTraceAuxiliary;
  let replay = task.mode == REPLAY_BOTH;
  aux.normal = select(task.normalOrOrigin, task.initialNormal, replay);
  aux.albedo = select(task.albedoOrDirection, vec3f(1.0), replay);
${viewport ? `  beginGuideCapture();
  if (captureGuide && !replay) { loadGuideMaterial(idx); }
` : ''}  resolveGuideTask(task, &aux);
  combinePair(&aux);
${viewport ? '  accumulateGuideMaterial(idx);' : ''}
  outAlbedo[idx] += vec4f(aux.albedo, f32(min(task.mode, 1u)));
  if (rtUniform.varianceMoments == 0) { outNormal[idx] += vec4f(aux.normal, 1.0); }
}` : ''}
`;
}

export function guideEntry(workgroupSize: number, splitGuide: boolean) {
  return splitGuide ? `@builtin(global_invocation_id) localId: vec3u, @builtin(num_workgroups) blocks: vec3u) {
  let globalId = localId + vec3u(guideOffset, 0u);
  let slotId = localId.x + localId.y * blocks.x * ${workgroupSize}u;` : "@builtin(global_invocation_id) globalId: vec3u) {";
}

export function accumulateGuide(splitGuide: boolean, viewport = false, splitPair = false) {
  const deferred = splitGuide || splitPair;
  return `${deferred ? `    if (deferGuide) {
      if (rtUniform.varianceMoments != 0) { accumulateNormalOrVariance(idx, liAndAlpha.rgb, outAux.normal); }
${splitPair ? '      enqueueGuide(idx, &outAux);' : `      if (pending.mode != REPLAY_BOTH) {
${viewport ? '        if (captureGuide) { storeGuideMaterial(idx); }\n' : ''}        pending.normalOrOrigin = outAux.normal;
        pending.albedoOrDirection = outAux.albedo;
        pending.mode = select(1u, 0u, outAux.isBlank);
      }
      saveTask(slotId, pending);`}
    } else {
` : ''}    outAlbedo[idx] += vec4f(outAux.albedo, select(1.0, 0.0, outAux.isBlank));
    accumulateNormalOrVariance(idx, liAndAlpha.rgb, outAux.normal);
${deferred ? '    }\n' : ''}${viewport ? (deferred ? '    if (!deferGuide) { accumulateGuideMaterial(idx); }\n' : '    accumulateGuideMaterial(idx);\n') : ''}`;
}

export function accumulateReflection(radianceOutputs: boolean, splitGuide: boolean) {
  return radianceOutputs ? `  if (!outAux.isShadowCatcher) {
    // Apply the same per-channel sample clamp as beauty.
    let denominator = select(vec3f(1.0), unclampedColor, abs(unclampedColor) > vec3f(1e-20));
    let reflected = outAux.specularRadiance * (liAndAlpha.rgb / denominator);
    let part = vec4f(select(vec3f(0.0), reflected, all(abs(reflected) < vec3f(INF))), 0.0);
    ${splitGuide ? 'outRadiance[idx] = bitcast<vec4u>(bitcast<vec4f>(outRadiance[idx]) + part);' : 'outRadiance[idx] += part;'}
  }
` : '';
}
