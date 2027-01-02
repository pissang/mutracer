import {probeDeclarations, probeHeader} from './pagingProbe.wgsl.js';
import {guideState} from '../../materialGraph/guideState.js';
import {materialCall, type MaterialShaderHooks} from '../materialShaderHooks.js';
import {resumeWidth, graphSlot, surveyLanes, CONTINUATION_BINDING, probeGroups, probeMasks, probeWords, queueHeaderFields, type PathContinuation} from '../../continuationLayout.js';

const nextDepth = 3;
export function pathFlags(surface: boolean) {
  return [
    ...(surface ? [] : ['path.volumeScattered']),
    'path.scatteringMediumEntered', 'path.scatteringIsDelta', 'path.isNextRefraction',
    ...(surface ? [] : ['si.volumeSuppressed']), 'si.albedoSampled', surface ? 'isNotTransparent' : 'isOpaque',
    '(*outAux).isBlank', 'path.fromEye', 'path.hitLight'
  ];
}
const positiveSpan = 1 << pathFlags(false).length;

export function forIntegrator(mode: PathContinuation | undefined, volume: boolean) {
  if (!mode) return undefined;
  const surface = mode === 'paged' || mode === 'surface' || mode === 'probeSurface';
  return volume === surface ? undefined : mode;
}

export function probing(mode?: PathContinuation) {
  return mode === 'probeBox' || mode === 'probeSurface';
}

export function declarations(mode: PathContinuation) {
  if (probing(mode)) return /* wgsl */ `
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> survey: array<atomic<u32>>;
var<private> canSuspend: bool;
var<private> primaryTr: f32;
var<private> surveyBase: u32;
var<private> surveyBit: u32;
`;
  return /* wgsl */ `
${continuationRecord}${mode === 'paged' ? probeDeclarations : ''}struct PathQueue {${queueHeaderFields}
  ${mode === 'paged' ? probeHeader : 'paths: array<Continuation>'}
}
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> queue: PathQueue;
var<private> slot: u32;
var<private> suspended: bool;
var<private> canSuspend: bool;
var<private> primaryTr: f32;
var<private> primaryAlbedo: vec3f;
var<private> primaryNormal: vec3f;
`;
}

// Each survey mask covers 32 lanes. Pick one complete
// group per stratum, varying the locations with the sample sequence.
function surveyCoordinates(edge: number) {
  const rows = surveyLanes / edge;
  return /* wgsl */ `
  let coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
  let grid = (vec2u(outputSize) + vec2u(${edge - 1}u, ${rows - 1}u)) / vec2u(${edge}u, ${rows}u);
  let group = coord.y / ${rows}u * grid.x + globalId.x / ${edge}u;
  let groups = grid.x * grid.y;
  let stride = (groups + ${probeGroups - 1}u) / ${probeGroups}u;
  let stratum = group / stride;
  if (stratum < groups / stride && group % stride == sampleHash(stratum ^ rtUniform.sampleSequenceOffset) % stride) {
    surveyBase = stratum * ${probeWords}u;
    surveyBit = 1u << (coord.y % ${rows}u * ${edge}u + globalId.x % ${edge}u);
  }`;
}

export function enqueue(mode: PathContinuation, tracking = false) {
  const surface = mode === 'surface' || mode === 'probeSurface';
  const flags = pathFlags(surface);
  if (!surface) flags.push(tracking ? 'primaryTr < 1.0' : 'cameraSpan.y > cameraSpan.x');
  const packed = flags.map((v,i) => `select(0u, ${1 << i}u, ${v})`);
  // Surface depth advances after the following query, unlike volume depth.
  const live = `${surface ? 'depth + 1' : 'depth'} == ${nextDepth} && !path.abort`;
  const eligible = surface ? `${probing(mode) ? '' : 'queue.resume == 0u && '}!sampleIgnored && si.albedoSampled` :
    `canSuspend && !split && traceVolume &&
        !resample && (primaryTr < 1.0 || si.albedoSampled)`;
  const medium = `si.mediumType != 0 || any(bitcast<vec3u>(si.mediumExtinction) != vec3u(0)) ||
          any(bitcast<vec3u>(si.mediumScattering) != vec3u(0)) ||
          bitcast<u32>(si.mediumAnisotropy) != 0u`;
  if (probing(mode)) return /* wgsl */ `
    if (surveyBit != 0u && pixelSampleIndex == rtUniform.sampleSequenceOffset &&
        !path.abort && ${surface ? '!sampleIgnored' : 'traceVolume && !resample && !split'}) {
      let next = ${surface ? 'depth + 1' : 'depth'};
      if (next == ${nextDepth}) {
        atomicOr(&survey[surveyBase + ${probeMasks.LIVE}u], surveyBit);
        if (${eligible}) {
          let field = select(${probeMasks.ELIGIBLE}u, ${probeMasks.MEDIUM}u, ${medium});
          atomicOr(&survey[surveyBase + field], surveyBit);
        }
      } else if (next == ${nextDepth + 2}) {
        atomicOr(&survey[surveyBase + ${probeMasks.TAIL}u], surveyBit);
      }
    }`;
  const rejected = mode === 'count' ? /* wgsl */ ` else if (${live} && traceVolume && !resample && queue.resume == 0u) {
      atomicAdd(&queue.other, 1u);
    }` : '';
  return /* wgsl */ `
    if (${live} && ${eligible}) {
      // Only the exact, zero-initialized medium can be reconstructed on resume.
      if (${medium}) {
        ${mode === 'count' ? 'atomicAdd(&queue.medium, 1u);' : ''}
        continue;
      }
      let index = atomicAdd(&queue.count, 1u);
      if (index >= arrayLength(&queue.paths)) { continue; }
      let pixel = rasterIndex;
      let flags = ${packed.join(' | ')};
      queue.paths[index] = Continuation(path.ray.o, path.ray.tMin, path.ray.d, path.ray.minOrder,
        path.li, path.alpha, path.beta, path.scatteringPdf, s0,
        ${surface ? '(*outAux).albedo, 1.0, (*outAux).normal' : `select((*outAux).albedo, primaryAlbedo, primaryTr < 1.0), ${tracking ? 'primaryMaximum' : 'primaryTr'},
        select((*outAux).normal, primaryNormal, primaryTr < 1.0)`}, pixel,
        flags | (u32(${surface ? 'event + 1' : 'event'}) << 16u), hashedCounter, si.triangleIndex, si.instanceIndex);
      suspended = true;
      return vec4f(0.0);
    }${rejected}`;
}

export function checkpoint() {
  const flags = pathFlags(true).concat('sampleIgnored');
  return `
    shadowNumber = 0u; newPrimary = event == 0 && progress.best.complete == 0u;
    progress.depth = depth; progress.sampling = samplingBounce; progress.bounce = bounceIndex;
    let flags = ${flags.map((v,i) => `select(0u, ${1 << i}u, ${v})`).join(' | ')};
    let checkpoint = Continuation(path.ray.o,path.ray.tMin,path.ray.d,path.ray.minOrder,
      path.li,path.alpha,path.beta,path.scatteringPdf,s0,(*outAux).albedo,1.,(*outAux).normal,
      rasterIndex,flags | (u32(event)<<16u),hashedCounter,si.triangleIndex,si.instanceIndex);
`;
}

export function restore(mode: PathContinuation) {
  if (mode === 'probeSurface') return '  for (var event = 0; event <= eventLimit; event++) {';
  if (mode === 'probeBox') return '';
  const paged = mode === 'paged';
  const surface = mode === 'surface' || paged;
  // Surface completeVertex advances depth after the next query. Volumes
  // advance it before enqueue, while the query still uses the prior stream.
  return /* wgsl */ `${surface ? '  var startEvent = 0;' : ''}
  if (queue.resume != 0u) {
    let p = queue.paths[slot]${paged ? '.path' : ''};${paged ? `
    progress = queue.paths[slot].progress;
    workDone = queue.paths[slot].work; missCounts = queue.paths[slot].misses;
    sampleIgnored = (p.flags & ${1<<pathFlags(true).length}u) != 0u;` : ''}
    path.ray = Ray(p.origin, p.near, p.direction, p.order);
    path.li = p.li; path.alpha = p.alpha; path.beta = p.beta; path.scatteringPdf = p.pdf;
    ${pathFlags(surface).map((v,i) => `${v} = (p.flags & ${1 << i}u) != 0u;`).join('\n    ')}
    s0 = p.rng; hashedCounter = p.counter;
    ${paged ? 'samplingBounce = progress.sampling; bounceIndex = progress.bounce;' : `samplingBounce = ${nextDepth - 1}u; bounceIndex = samplingBounce;`}
    si.triangleIndex = p.triangle; si.instanceIndex = p.instance;
    ${surface ? `(*outAux).albedo = p.albedo; (*outAux).normal = p.normal;
    startEvent = i32(p.flags >> 16u); depth = ${paged ? 'progress.depth' : 'i32(samplingBounce)'};
  }
  for (var event = startEvent; event <= eventLimit; event++) {` : `first = false; query = true; event = i32(p.flags >> 16u); depth = ${nextDepth};
  }`}`;
}

// A tracked guide needs the original segment end for its stochastic walk.
// Its binary coverage fits in the span bit, leaving the tr word for that end.
export function primary(tracking: boolean) {
  return /* wgsl */ `  ${tracking ? '' : 'var cameraSpan: vec2f; '}var guideTr: f32;
  if (queue.resume != 0u) {
    let p = queue.paths[slot];
    ${tracking ? `maximum = p.tr;
    guideTr = select(1.0, 0.0, (p.flags & ${positiveSpan}u) != 0u);` : `cameraSpan.y = select(0.0, 1.0, (p.flags & ${positiveSpan}u) != 0u);
    guideTr = p.tr;`}
    (*outAux).albedo = p.albedo; (*outAux).normal = p.normal;
  } else {`;
}

// The first segment owns the primary material. The resumed segment owns
// final radiance and guides, and never replays the primary hit.
export function suspend(mode: PathContinuation | undefined, viewport: boolean) {
  if (!mode || probing(mode)) return '';
  return viewport ? '  if (suspended) { accumulateGuideMaterial(idx); return; }\n' : '  if (suspended) { return; }\n';
}

export function coordinates(edge: number, mode: PathContinuation, native = false) {
  if (probing(mode)) return surveyCoordinates(edge);
  return /* wgsl */ `
  var coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
  if (queue.resume != 0u) {
    slot = globalId.x * ${edge}u + globalId.y;${native ? `
    if (queue.resume > 1u) {
      slot = globalId.x + globalId.y * queue.resume;
    }` : ''}
    if (slot >= atomicLoad(&queue.count)) { return; }
    ${mode === 'count' ? 'atomicAdd(&queue.resumed, 1u);' : ''}
    ${mode === 'paged' ? `slot = queue.paths[slot].tickets[queue.page - 1u];
    if (queue.paths[slot].progress.requested != queue.page) { atomicAdd(&queue.overflow,1u); return; }
    atomicAdd(&queue.resumed,1u);
    let pixel = slot;` : 'let pixel = queue.paths[slot].pixel;'}
    let width = u32(outputSize.x);
    coord = vec2u(pixel % width, pixel / width);
  }`;
}

export const continuationRecord = `struct Continuation {
  origin: vec3f, near: f32,
  direction: vec3f, order: i32,
  li: vec3f, alpha: f32,
  beta: vec3f, pdf: f32,
  rng: vec4u,
  albedo: vec3f, tr: f32,
  normal: vec3f, pixel: u32,
  flags: u32, counter: u32, triangle: i32, instance: i32,
}
`;

// Both launches consume contiguous blocks of hits. A compute grid is
// one group tall. The indirect raster can clip its last tile row, so keep
// that partial row linear to visit each remaining ticket exactly once.
function graphLaneOffset(edge: number) {
  if (resumeWidth % edge !== 0) {
    return `let lane = select(globalId.x * ${edge}u + globalId.y, globalId.x + globalId.y * ${resumeWidth}u, graphQ.resume >= ${resumeWidth}u);`;
  }
  const bits: string[] = [];
  for (let bit = 1; bit < edge; bit *= 2) {
    bits.push(`((x & ${bit}u) * ${bit}u)`, `((y & ${bit}u) * ${bit * 2}u)`);
  }
  return /* wgsl */ `let x = globalId.x;
    let y = globalId.y;
    let row = y & ~${edge - 1}u;
    let morton = ${bits.join(' | ') || '0u'};
    var lane = row * ${resumeWidth}u + (x & ~${edge - 1}u) * ${edge}u + morton;
    if (graphQ.resume >= ${resumeWidth}u && (row + ${edge}u) * ${resumeWidth}u > graphQ.attempted - graphQ.first) {
      lane = x + y * ${resumeWidth}u;
    }`;
}

export function graphCoordinates(edge: number, splitPair = false) {
    return /* wgsl */ `
  if (graphQ.resume != 0u) {
    ${graphLaneOffset(edge)}
    let ticket = graphQ.first + lane;
    if (ticket >= graphQ.attempted) { return; }
    let index = graphIndex(ticket);
    atomicAdd(&graphQ.resumed, 1u);${splitPair ? `
    let layer = ${graphSlot('index')}.layer;
    // A fresh guide has no surface to restore. Positive depths restore
    // their own hits in pairedGuide, after this dispatch.
    if (layer == 0) { atomicAdd(&graphQ.fast, 1u); }
    if (layer >= 0) { return; }` : ''}
    let pixel = ${graphSlot('index')}.pixel;
    let width = u32(outputSize.x);
    coord = vec2u(pixel % width, pixel / width);
    graphLast = index + 1u;
    graphFast = ${splitPair ? 'true' : graphSlot('index') + '.layer < 0'};
    graphReady = true;
  }`;
}

// The material boundary is after traversal and before any material or light
// draws. In particular depth has not advanced yet for a secondary surface.
export function surfaceLoop(mode: PathContinuation | undefined, deferred: boolean, lightTree: boolean, viewport: boolean, paired: boolean) {
  if (deferred) return `  var startEvent = 0;
${graphRestore(true, lightTree, viewport, paired)}  for (var event = startEvent; event <= eventLimit; event++) {`;
  return mode ? restore(mode) : '  for (var event = 0; event <= eventLimit; event++) {';
}

export function surfaceMaterial(hooks: MaterialShaderHooks, lightTree: boolean, viewport: boolean, paired: boolean) {
  return `    ${graphQuery('surface', lightTree, viewport, paired)}
    graphMiss = !si.hit;
    ${materialCall('&ma', 'si', hooks)}
    graphMiss = false;
    if (graphSuspended) { return vec4f(0); }
`;
}

function graphFlags(surface: boolean) {
  return pathFlags(surface).concat(surface ? ['sampleIgnored'] : ['resample', 'previewLighting']);
}

export function graphRestore(surface: boolean, lightTree: boolean, viewport = false, paired = false) {
  const flags = graphFlags(surface);
  const unpack = (name: string) => `${name} = (p.flags & ${1 << flags.indexOf(name)}u) != 0u;`;
  return /* wgsl */ `
  if (graphFast) {
    let h = &${graphSlot('graphLast-1u')};
    hashedCounter = (*h).counter;${surface ? `
    // main already reconstructed the initial camera path.
    if ((*h).layer != -1) {` : ''}
    let tail = &${graphSlot('graphLast-1u', 'tails')};
    let p = (*tail).path;
    path.ray = Ray(p.origin, p.near, p.direction, p.order);
    path.li = p.li; path.alpha = p.alpha; path.beta = p.beta; path.scatteringPdf = p.pdf;
${lightTree ? '    path.lightTreeOrigin = (*tail).origin;' : ''}
    ${(surface ? flags : pathFlags(false)).map(unpack).join('\n    ')}
    samplingBounce = (*tail).sampling; bounceIndex = (*tail).bounce;
    depth = -2 - (*h).layer;
    ${surface ? `(*outAux).albedo = p.albedo; (*outAux).normal = p.normal;
    startEvent = i32(p.flags >> 16u);
    ${guideState(false, viewport, paired)}` : `${unpack('resample')}
    first = false; query = true; event = i32(p.flags >> 16u);
    ${unpack('previewLighting')}
    ${guideState(false, false, false)}`}${surface ? '\n    }' : ''}
  }
`;
}

export function graphQuery(kind: 'surface' | 'volume' | 'secondary', lightTree: boolean, viewport = false, paired = false) {
  const surface = kind === 'surface';
  const camera = kind === 'volume';
  const flags = graphFlags(surface);
  return /* wgsl */ `if (graphReady) {${!camera ? '' : `
        if (first) { layer = ${graphSlot('graphLast-1u')}.layer; }`}
        restoreSurface(&si, path.ray);
      } else {
        intersectScene(path.ray, &si, depth, event != 0, path.isNextRefraction, ${surface ? 'event == 0' : camera ? 'first && layer == 0' : 'false'});
        if (saveSurface(&si,${camera ? 'select(-1, layer, first)' : '-1'})) {
          if (graphSave != 0u${camera ? ' && !first' : ''}) {
            ${surface ? '' : 'if (split) { atomicAdd(&graphQ.misses,1u); }'}
            let h = &${graphSlot('graphSave-1u')};
            // Nonnegative layers belong to the volume walk. Reserve -1 for
            // a fresh camera path and encode every saved depth below it.
            ${surface ? `if (event == 0) {
              (*h).layer = -1;
            } else {` : ''}
            let tail = &${graphSlot('graphSave-1u', 'tails')};
            (*h).layer = -2 - depth;
            ${guideState(true, viewport, paired)}
            (*tail).sampling = samplingBounce; (*tail).bounce = bounceIndex;
            let flags = ${flags.map((v,i)=>`select(0u,${1<<i}u,${v})`).join(' | ')};
            (*tail).path = GraphPath(path.ray.o,path.ray.tMin,path.ray.d,path.ray.minOrder,path.li,path.alpha,
              path.beta,path.scatteringPdf,${surface ? '(*outAux).albedo,1.,(*outAux).normal' : `select((*outAux).albedo,graphAlbedo,!followGuide && graphTr<1.),graphTr,
              select((*outAux).normal,graphNormal,!followGuide && graphTr<1.)`},flags | (u32(event)<<16u));
            ${lightTree ? '(*tail).origin = path.lightTreeOrigin;' : ''}${surface ? '\n            }' : ''}
            ${surface ? viewport && !paired ? 'if (si.albedoSampled) { accumulateGuideMaterial((*h).pixel); }' : '' : '(*tail).maximum = graphMax;'}
          }
          return vec4f(0);
        }
      }`;
}
