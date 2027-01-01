import {claimTicket, graphSlot} from '../../continuationLayout.js';

const captureShift = 4;
const opaqueShift = 5;
const branchShift = 2;

// The beauty path and its complementary guide use the same ticket, never
// concurrently. Positive layers on surface paths denote guide depth.
export const guideTask = /* wgsl */ `
struct GuideTask {
  origin: vec3f, triangle: i32,
  direction: vec3f, weight: f32,
  initialNormal: vec3f, instance: i32,
  normalOrOrigin: vec3f, counter: u32,
  albedoOrDirection: vec3f, mode: u32,
}
`;

export function guideStorage(viewport = true) {
  return guideTask + (viewport ? /* wgsl */ `
struct GraphReflectance { diffuse: vec3f, specular: vec3f, roughness: f32 }
struct GraphGuide {
  task: GuideTask,
  tint: vec3f, remain: f32,
  blendAlbedo: vec3f, layer: i32,
  blendNormal: vec3f, flags: u32,
  ownNormal: vec3f, interfaceId: i32,
  projection: vec3f, projectionWeight: f32,
  plane: vec3f, thickness: f32,
  current: GraphReflectance, sampled: GraphReflectance, other: GraphReflectance,
}
` : /* wgsl */ `
struct GraphGuide {
  task: GuideTask,
  tint: vec3f, remain: f32,
  blendAlbedo: vec3f, layer: i32,
  blendNormal: vec3f, flags: u32,
  ownNormal: vec3f, _pad: u32,
}
`);
}

export function queuedGuides(viewport: boolean) {
  return /* wgsl */ `
var<private> pending: GuideTask;
var<private> deferGuide: bool;
var<private> guideBranch: u32;
var<private> guideDepth: i32;
var<private> guideLayer: i32;
fn applyGuidePair(aux: ptr<function, RayTraceAuxiliary>) {
  if ((*aux).pair.share > 0.0) { deferGuide = true; }
}
${viewport ? `fn graphReflectance(r: ViewportReflectance) -> GraphReflectance {
  return GraphReflectance(r.diffuse, r.specular, r.roughness);
}
fn readReflectance(r: GraphReflectance) -> ViewportReflectance {
  return ViewportReflectance(r.diffuse, r.specular, r.roughness);
}` : ''}
fn saveGuideState(aux: ptr<function, RayTraceAuxiliary>) {
  let g = &${graphSlot('graphSave-1u', 'guides')};
  // A sharp sheet can replay both lobes even at a zero blend weight.
  let hasTask = deferGuide || pending.weight != 0.;
  (*g).flags = u32(deferGuide) | (u32(hasTask) << 1u) |
    (guideBranch << ${branchShift}u) | (u32((*aux).pair.eligible) << 3u)${viewport ? ` | (u32(captureGuide) << ${captureShift}u) |
    (u32(primaryGuideAlpha >= 1.0) << ${opaqueShift}u)` : ''};
  if (hasTask) { (*g).task = pending; }
  (*g).tint = (*aux).guideTint; (*g).remain = (*aux).guideRemain;
  (*g).blendAlbedo = (*aux).guideBlendAlbedo; (*g).blendNormal = (*aux).guideBlendNormal;
  (*g).ownNormal = (*aux).guideOwnNormal;
${viewport ? `  if (captureGuide) {
    (*g).current = graphReflectance(guideMaterial);
    (*g).interfaceId = projectInterface;
    (*g).projection = projectionOrigin; (*g).projectionWeight = projectionShare;
    (*g).plane = projectionNormal; (*g).thickness = slabThickness;
  }` : ''}
}
fn loadGuideState(aux: ptr<function, RayTraceAuxiliary>) {
  let g = &${graphSlot('graphLast-1u', 'guides')};
  deferGuide = ((*g).flags & 1u) != 0u;
  if (((*g).flags & 2u) != 0u) { pending = (*g).task; (*aux).pair.share = abs(pending.weight); }
  (*aux).pair.eligible = ((*g).flags & 8u) != 0u;
  (*aux).guideTint = (*g).tint; (*aux).guideRemain = (*g).remain;
  (*aux).guideBlendAlbedo = (*g).blendAlbedo; (*aux).guideBlendNormal = (*g).blendNormal;
  (*aux).guideOwnNormal = (*g).ownNormal;
${viewport ? `  captureGuide = ((*g).flags & ${1 << captureShift}u) != 0u;
  primaryGuideAlpha = f32(((*g).flags >> ${opaqueShift}u) & 1u);
  if (captureGuide) {
    guideMaterial = readReflectance((*g).current);
    projectInterface = (*g).interfaceId;
    projectionOrigin = (*g).projection; projectionShare = (*g).projectionWeight;
    projectionNormal = (*g).plane; slabThickness = (*g).thickness;
  }` : ''}
}
`;
}

// A guide can suspend on either lobe. Both entry points reuse the same
// path fields for the partially resolved pair. Only inline execution still
// owes the radiance write when the walk resumes.
function resolveQueuedGuide(inline: boolean) {
  return /* wgsl */ `resolveGuideTask(pending, &outAux);
    if (graphSuspended) {
      if (graphSave != 0u) {
        let p = &${graphSlot('graphSave-1u', 'tails')}.path;${inline ? `
        (*p).li = liAndAlpha.rgb; (*p).alpha = liAndAlpha.a;` : ''}
        (*p).flags |= u32(outAux.isBlank);
        (*p).albedo = outAux.albedo; (*p).normal = outAux.normal;
        (*p).beta = outAux.pair.albedo; (*p).pdf = outAux.pair.share;
        (*p).origin = outAux.pair.normal;
      }
      return;
    }
    combinePair(&outAux);`;
}

// After beauty completes the path record is free. Keep the uncommitted
// radiance and guide pair there until both walks have finished.
export function queueIntegration() {
  return /* wgsl */ `
  var liAndAlpha: vec4f;
  if (graphReady && !graphFast) {
    let p = &${graphSlot('graphLast-1u', 'tails')}.path;
    let g = &${graphSlot('graphLast-1u', 'guides')};
    pending = (*g).task;
    guideBranch = ((*g).flags >> ${branchShift}u) & 1u;
    guideDepth = ${graphSlot('graphLast-1u')}.layer;
    guideLayer = (*g).layer;
    liAndAlpha = vec4f((*p).li, (*p).alpha);
    outAux.isBlank = ((*p).flags & 1u) != 0u;
    outAux.albedo = (*p).albedo; outAux.normal = (*p).normal;
    outAux.pair = GuidePair((*p).beta, (*p).pdf, (*p).origin, false);
    deferGuide = true;
  } else {
    liAndAlpha = integrator(uv + jitter, cam, &outAux);
    if (graphSuspended) { return; }
    outAux.pair.share = 0.;
  }
  if (deferGuide) {
    ${resolveQueuedGuide(true)}
  }`;
}

export const guideIntersection = /* wgsl */ `
    if (graphReady) {
      layer = guideLayer;
      restoreSurface(si, ray);
      let h = &${graphSlot('graphLast-1u')};
      hashedCounter = (*h).counter;
    } else {
      intersectScene(ray, si, depth - 1, true, trans, false);
      if (saveSurface(si, depth)) {
        if (graphSave != 0u) {
          ${graphSlot('graphSave-1u')}.layer = depth;
          ${graphSlot('graphSave-1u', 'guides')}.layer = layer;
          let tail = &${graphSlot('graphSave-1u', 'tails')};
          // A skipped alpha layer keeps the current ray's refraction
          // state, which can change after the first guide bounce.
          (*tail).path.flags = u32(trans) << 1u;
          (*tail).path.direction = ray.d;
          (*tail).origin = ray.o;
        }
        return GUIDE_EXHAUSTED;
      }
    }`;

// A zero layer transfers a finished beauty slot to the guide kernel. Positive
// layers resume a material hit. Beauty has already committed the radiance.
export function queuedGuideEntry(edge: number, viewport: boolean) {
  return /* wgsl */ `
fn enqueueGuide(idx: u32, aux: ptr<function, RayTraceAuxiliary>) {
  var slot = graphLast;
  if (slot == 0u) {
    ${claimTicket('guide')}
    slot = ticket + 1u;
  }
  let h = &${graphSlot('slot-1u')};
  let g = &${graphSlot('slot-1u', 'guides')};
  let p = &${graphSlot('slot-1u', 'tails')}.path;
  (*h).pixel = idx;
  (*h).layer = 0;
  (*g).task = pending;
  (*p).flags = u32((*aux).isBlank);
  (*p).normal = (*aux).normal;
  (*p).albedo = (*aux).albedo;${viewport ? `
  (*g).flags = u32(captureGuide) << ${captureShift}u;
  if (captureGuide) { (*g).sampled = graphReflectance(guideMaterial); }` : ''}
}

@compute @workgroup_size(${edge},${edge},1)
fn pairedGuide(@builtin(global_invocation_id) id: vec3u) {
  let ticket = graphQ.first + graphLane(id);
  if (ticket >= graphQ.attempted) { return; }
  let index = graphIndex(ticket);
  let h = &${graphSlot('index')};
  if ((*h).layer < 0) { return; }
  let g = &${graphSlot('index', 'guides')};
  let path = &${graphSlot('index', 'tails')}.path;
  let idx = (*h).pixel;
  let width = u32(rtUniform.outputSize.x);
  rasterIndex = idx;
  samplingPixel = rasterPixel(vec2u(idx % width, idx / width));
  pixelSampleIndex = u32(outNormal[idx].a) + rtUniform.sampleSequenceOffset - u32(rtUniform.varianceMoments != 0);
  graphLast = index + 1u;
  guideDepth = (*h).layer;
  graphReady = guideDepth > 0;
  pending = (*g).task;
  deferGuide = true;
  var outAux: RayTraceAuxiliary;
  outAux.normal = (*path).normal;
  outAux.albedo = (*path).albedo;
  outAux.isBlank = ((*path).flags & 1u) != 0u;${viewport ? `
  captureGuide = ((*g).flags & ${1 << captureShift}u) != 0u;` : ''}
  if (graphReady) {
    guideBranch = ((*g).flags >> ${branchShift}u) & 1u;
    guideLayer = (*g).layer;
    outAux.pair = GuidePair((*path).beta, (*path).pdf, (*path).origin, false);
  }${viewport ? ` else if (captureGuide) {
    guideMaterial = readReflectance((*g).sampled);
  }` : ''}
  ${resolveQueuedGuide(false)}${viewport ? '\n  accumulateGuideMaterial(idx);' : ''}
  outAlbedo[idx] += vec4f(outAux.albedo, select(1.0, 0.0, outAux.isBlank));
  if (rtUniform.varianceMoments == 0) { outNormal[idx] += vec4f(outAux.normal, 1.0); }
}
`;
}
