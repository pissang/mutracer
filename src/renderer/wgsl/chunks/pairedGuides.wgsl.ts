import {GUIDE_OFFSET_BINDING, guideTaskVectors} from '../../guideLayout.js';
import {CONTINUATION_BINDING} from '../../continuationLayout.js';
import {activeCoordinates} from '../activeCoordinates.wgsl.js';
import {MAX_DENOISING_GUIDE_DEPTH} from '../../denoisingGuidePolicy.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';
import {nullBoundaryCosine, nullBoundaryTest} from './openPbrLobes.wgsl.js';
import {guideSurfaceWgsl} from './sampleMaterial.wgsl.js';

export function pairedGuidesWgsl(hooks: MaterialShaderHooks, anisotropy: boolean, coat: boolean, hasSceneAlpha: boolean, split: boolean, edge: number, shared: boolean, opaqueGuides = false) {
  return /* wgsl */ `
${guideSurfaceWgsl(anisotropy, coat)}

// Only the missing guide survives the camera vertex. A zero share leaves
// the original guide intact, including partial metal blends on miss or RR.
struct GuidePair {
  albedo: vec3f,
  share: f32,
  normal: vec3f,
  eligible: bool,
}

// Combine pure checks eagerly. Keep sampling and traversal short-circuited.
fn validGuideDirection(d: vec3f) -> bool {
  let length2 = dot(d, d);
  return (length2 > 0.5) & (length2 < 3.402823e38);
}

fn validGuideSample(d: vec3f, pdf: f32, response: vec3f) -> bool {
  return validGuideDirection(d) & (pdf > 0.0) & (pdf < 3.402823e38) &
    any(response != vec3f(0.0)) & all(abs(response) < vec3f(3.402823e38));
}

${split ? `
struct GuideTask {
  origin: vec3f, triangle: i32,
  direction: vec3f, weight: f32,
  initialNormal: vec3f, instance: i32,
  baseNormal: vec3f, counter: u32,
  baseAlbedo: vec3f, blank: u32,
}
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
  outRadiance[i + 3u] = vec4u(bitcast<vec3u>(t.baseNormal), t.counter);
  outRadiance[i + 4u] = vec4u(bitcast<vec3u>(t.baseAlbedo), t.blank);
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
var<private> deferGuide: bool;

fn applyGuidePair(aux: ptr<function, RayTraceAuxiliary>) {
  if ((*aux).pair.share > 0.0) { deferGuide = true; }
}` : ''}
fn ${split ? 'combinePair' : 'applyGuidePair'}(aux: ptr<function, RayTraceAuxiliary>) {
  let pair = (*aux).pair;
  if (!(pair.share > 0.0)) { return; }
  let n = mix((*aux).normal, pair.normal, pair.share);
  let a = mix((*aux).albedo, pair.albedo, pair.share);
  if ((dot(n, n) > 1e-8) & all(abs(n) < vec3f(3.402823e38)) & all(abs(a) < vec3f(3.402823e38))) {
    // Keep the vector length through sample accumulation.
    (*aux).normal = n;
    (*aux).albedo = a;
  }
}

struct GuideStart {
  direction: vec3f,
  transmit: bool,
  valid: bool,
}

// Only the camera pair needs the evaluated BSDF. Later guide hits follow
// the same lobe and direction draws without accumulating radiance or MIS.
fn sampleGuideDirection(prepared: OpenPbrPreparedBsdf, draw: vec3f, d: ptr<function, vec3f>,
    trans: ptr<function, bool>) -> bool {
  if (${nullBoundaryTest('prepared', '      ')}) {
    *d = openpbr_to_world(prepared.basis, -prepared.viewLocal);
    *trans = true;
    let tint = openpbr_transmission_tint(prepared.material)
        * openpbr_coat_base_scale(prepared, ${nullBoundaryCosine(coat, '*d')});
    return validGuideSample(*d, 1.0, tint);
  }
  var rough: f32; var spec: bool; var diffuse: bool; var lobe: u32; var ms: bool;
  if (!openpbr_sample_direction(prepared, draw, d, trans, &rough, &spec, &diffuse, &lobe, &ms)) {
    return false;
  }
  return validGuideDirection(*d);
}

// No lighting, roulette or further splitting. Continue through transparent
// coverage without charging a scattering event against the guide budget.
fn walkMissingGuide(first: SurfaceInteraction, eye: vec3f, guide: GuideStart, extra: ptr<function, RayTraceAuxiliary>) -> bool {
  var si = first;
  var d = guide.direction; var trans = guide.transmit;
  var incoming = eye;
  for (var depth = 1; depth <= ${MAX_DENOISING_GUIDE_DEPTH}; depth++) {
    var ma: OpenPbrResolvedMaterial;
    var origin: vec3f;
    ${split ? 'if (depth == 1) { origin = eye; } else ' : ''}if (trans) { origin = transmissionRayOrigin(si.position, d, incoming); }
    else { origin = offsetSurfaceRay(si.position, si.faceNormal, d, incoming); }
    var ray = makeRay(origin, d);
${hasSceneAlpha ? `    var accepted = false;
    for (var query = 0; query < 16; query++) {
` : ''}      intersectScene(ray, &si, depth - 1, true, trans, false);
      if (!si.hit) {
        finishDenoisingGuides(&si, extra);
        return true;
      }
      ${materialCall('&ma', 'si', hooks)}
      samplingBounce = u32(depth);
${hasSceneAlpha ? `      if (alphaCoverageMaterial(ma.materialType, false) && ma.alpha < 1.0 &&
          (ma.alpha <= 0.0 || hashedSample(3u) >= ma.alpha)) {
        ray = continueAlpha(ray, si);
        continue;
      }
      accepted = true;
      break;
    }
    if (!accepted) { return false; }
` : ''}    if (ma.materialType != STANDARD && ma.materialType != UNLIT) { return false; }
    if (updateDenoisingGuides(&si, &ma, extra, depth${opaqueGuides ? ', -ray.d' : ''})) { return true; }
    if (depth == ${MAX_DENOISING_GUIDE_DEPTH}) { return false; }
    let prepared = prepareGuideSurface(&si, &ma, ray);
    incoming = ray.o;
    let draw = vec3f(sample2D(bounceDim(BSDF_DIRECTION)), sample1D(bounceDim(BSDF_LOBE)));
    if (!sampleGuideDirection(prepared, draw, &d, &trans)) { return false; }
  }
  return false;
}

// A negative draw keeps the beauty guide alone.
fn complementaryLobeDraw(bsdf: OpenPbrPreparedBsdf, draw: vec3f, lobe: u32, beauty: ScatteringWork) -> f32 {
  let r = bsdf.probabilities[OPENPBR_LOBE_SPECULAR];
  let t = bsdf.probabilities[OPENPBR_LOBE_TRANSMISSION];
  // The BSDF puts multiple scattering first inside the transmission
  // interval. Its mere presence must not disqualify every camera sample.
  let singleT = t * (1.0 - bsdf.dielectricMsProbability);
  let supported = (r > 1e-6) & (singleT > 1e-6) & (abs(r + t - 1.0) <= 1e-6) & (draw.z < r + t);
  // Check the actual lobe as well as the nominal interval: a tiny third
  // lobe can fit within the probability sum tolerance.
  let reflected = draw.z < r;
  if (!supported | (beauty.transmission == reflected) |
      (lobe != select(u32(OPENPBR_LOBE_TRANSMISSION), u32(OPENPBR_LOBE_SPECULAR), reflected)) |
      !validGuideSample(beauty.direction, beauty.pdf, beauty.response)) { return -1.0; }

  // Preserve the actual microfacet draw. Only move the lobe draw to the
  // midpoint of the other interval. Structured samples are keyed by dimension.
  let start = bsdf.probabilities[OPENPBR_LOBE_FUZZ] + bsdf.probabilities[OPENPBR_LOBE_COAT] +
    bsdf.probabilities[OPENPBR_LOBE_METAL];
  let transmissionMid = start + r + (0.5 + 0.5 * bsdf.dielectricMsProbability) * t;
  return select(start + 0.5 * r, transmissionMid, reflected);
}

fn sampleMissingGuide(si: ptr<function, SurfaceInteraction>, eye: vec3f, bsdf: OpenPbrPreparedBsdf,
    guide: GuideStart, aux: ptr<function, RayTraceAuxiliary>) {
  // A transmitted guide complements a reflected beauty sample.
  let reflected = guide.transmit;
  let r = bsdf.probabilities[OPENPBR_LOBE_SPECULAR];
  let t = bsdf.probabilities[OPENPBR_LOBE_TRANSMISSION];
  // Weight the two guides by the square roots of their conditional probabilities.
  let p = r / (r + t);
  let w = sqrt(p) / (sqrt(p) + sqrt(1.0 - p));
  let share = select(w, 1.0 - w, reflected);
${split ? `  (*aux).pair.share = share;
  pending.weight = select(-(*aux).pair.share, (*aux).pair.share, guide.transmit);
  if (guide.transmit) { pending.origin = transmissionRayOrigin((*si).position, guide.direction, eye); }
  else { pending.origin = offsetSurfaceRay((*si).position, (*si).faceNormal, guide.direction, eye); }
  pending.instance = (*si).instanceIndex;
  pending.triangle = (*si).triangleIndex;
  pending.direction = guide.direction;
  pending.initialNormal = (*aux).normal;
  pending.counter = hashedCounter;
` : `  let rng = s0;
  let counter = hashedCounter;
  let bounce = samplingBounce;
  var extra: RayTraceAuxiliary;
  extra.normal = (*aux).normal;
  extra.albedo = (*aux).albedo;
  resetMetalGuide(&extra);
  let completed = walkMissingGuide(*si, eye, guide, &extra);
  s0 = rng;
  hashedCounter = counter;
  samplingBounce = bounce;
  if (completed) {
    (*aux).pair.share = share;
    (*aux).pair.normal = extra.normal;
    (*aux).pair.albedo = extra.albedo;
  }`}
}
${split ? `@compute @workgroup_size(${edge},${edge},1)
fn pairedGuide(${guideEntry(edge, true)}
  let outputSize = rtUniform.outputSize;
  let scaleOffset = rtUniform.scaleOffset;
  ${activeCoordinates(edge)}
  if (any(coord >= vec2u(outputSize))) { return; }
  let idx = coord.x + coord.y * u32(outputSize.x);
  if (taskWeight(slotId) == 0.0) { return; }
  let task = loadTask(slotId);
  samplingPixel = rasterPixel(coord);
  pixelSampleIndex = u32(outNormal[idx].a) + rtUniform.sampleSequenceOffset - u32(rtUniform.varianceMoments != 0);
  samplingBounce = 0u;
  hashedCounter = task.counter;
  var si: SurfaceInteraction;
  si.instanceIndex = task.instance;
  si.triangleIndex = task.triangle;
  var extra: RayTraceAuxiliary;
  // Eligible camera dielectrics always start with a white albedo guide.
  extra.albedo = vec3f(1.0);
  extra.normal = task.initialNormal;
  resetMetalGuide(&extra);
  var aux: RayTraceAuxiliary;
  aux.normal = task.baseNormal;
  aux.albedo = task.baseAlbedo;
  if (walkMissingGuide(si, task.origin, GuideStart(task.direction, task.weight > 0.0, true), &extra)) {
    aux.pair.normal = extra.normal;
    aux.pair.albedo = extra.albedo;
    aux.pair.share = abs(task.weight);
    combinePair(&aux);
  }
  outAlbedo[idx] += vec4f(aux.albedo, f32(task.blank));
  if (rtUniform.varianceMoments == 0) { outNormal[idx] += vec4f(aux.normal, 1.0); }
}` : ''}
`;
}

export function guideEntry(workgroupSize: number, splitGuide: boolean) {
  return splitGuide ? `@builtin(global_invocation_id) localId: vec3u, @builtin(num_workgroups) blocks: vec3u) {
  let globalId = localId + vec3u(guideOffset, 0u);
  let slotId = localId.x + localId.y * blocks.x * ${workgroupSize}u;` : "@builtin(global_invocation_id) globalId: vec3u) {";
}

export function accumulateGuide(splitGuide: boolean) {
  return `${splitGuide ? `    if (deferGuide) {
      if (rtUniform.varianceMoments != 0) { accumulateNormalOrVariance(idx, liAndAlpha.rgb, outAux.normal); }
      pending.baseNormal = outAux.normal;
      pending.baseAlbedo = outAux.albedo;
      pending.blank = select(1u, 0u, outAux.isBlank);
      saveTask(slotId, pending);
    } else {
` : ''}    outAlbedo[idx] += vec4f(outAux.albedo, select(1.0, 0.0, outAux.isBlank));
    accumulateNormalOrVariance(idx, liAndAlpha.rgb, outAux.normal);
${splitGuide ? '    }\n' : ''}`;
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
