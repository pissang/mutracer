import {CONTINUATION_BINDING, queueHeaderFields, type VolumeContinuation} from '../../volumeContinuation.js';

const nextDepth = 3;
const flags = [
  'path.volumeScattered', 'path.scatteringMediumEntered', 'path.scatteringIsDelta',
  'path.isNextRefraction', 'si.volumeSuppressed', 'si.albedoSampled', 'isOpaque',
  '(*outAux).isBlank', 'path.fromEye', 'path.hitLight'
];
const positiveSpan = 1 << flags.length;

export const declarations = /* wgsl */ `
struct Continuation {
  origin: vec3f, near: f32,
  direction: vec3f, order: i32,
  li: vec3f, alpha: f32,
  beta: vec3f, pdf: f32,
  rng: vec4u,
  albedo: vec3f, tr: f32,
  normal: vec3f, pixel: u32,
  flags: u32, counter: u32, triangle: i32, instance: i32,
}
struct PathQueue {${queueHeaderFields}
  paths: array<Continuation>
}
@group(3) @binding(${CONTINUATION_BINDING}) var<storage, read_write> queue: PathQueue;
var<private> slot: u32;
var<private> suspended: bool;
var<private> canSuspend: bool;
var<private> primaryTr: f32;
var<private> primaryAlbedo: vec3f;
var<private> primaryNormal: vec3f;
`;

export function enqueue(mode: VolumeContinuation) {
  const packed = [...flags, 'cameraSpan.y > cameraSpan.x'].map((v,i) => `select(0u, ${1 << i}u, ${v})`);
  // canSuspend already excludes resumed paths and guide replay. Only diagnostics
  // need to distinguish first-pass paths rejected before the medium check.
  const live = `depth == ${nextDepth} && !path.abort`;
  const rejected = mode === 'count' ? /* wgsl */ ` else if (${live} && traceVolume && !resample && queue.resume == 0u) {
      atomicAdd(&queue.other, 1u);
    }` : '';
  return /* wgsl */ `
    if (${live} && canSuspend && !split && traceVolume &&
        !resample && (primaryTr < 1.0 || si.albedoSampled)) {
      // Only the exact, zero-initialized medium can be reconstructed on resume.
      if (si.mediumType != 0 || any(bitcast<vec3u>(si.mediumExtinction) != vec3u(0)) ||
          any(bitcast<vec3u>(si.mediumScattering) != vec3u(0)) ||
          bitcast<u32>(si.mediumAnisotropy) != 0u) {
        ${mode === 'count' ? 'atomicAdd(&queue.medium, 1u);' : ''}
        continue;
      }
      let index = atomicAdd(&queue.count, 1u);
      if (index >= arrayLength(&queue.paths)) { continue; }
      let pixel = samplingPixel.x + samplingPixel.y * u32(rtUniform.outputSize.x);
      let flags = ${packed.join(' | ')};
      queue.paths[index] = Continuation(path.ray.o, path.ray.tMin, path.ray.d, path.ray.minOrder,
        path.li, path.alpha, path.beta, path.scatteringPdf, s0,
        select((*outAux).albedo, primaryAlbedo, primaryTr < 1.0), primaryTr,
        select((*outAux).normal, primaryNormal, primaryTr < 1.0), pixel,
        flags | (u32(event) << 16u), hashedCounter, si.triangleIndex, si.instanceIndex);
      suspended = true;
      return vec4f(0.0);
    }${rejected}`;
}

export const restore = /* wgsl */ `
  if (queue.resume != 0u) {
    let p = queue.paths[slot];
    path.ray = Ray(p.origin, p.near, p.direction, p.order);
    path.li = p.li; path.alpha = p.alpha; path.beta = p.beta; path.scatteringPdf = p.pdf;
    ${flags.map((v,i) => `${v} = (p.flags & ${1 << i}u) != 0u;`).join('\n    ')}
    s0 = p.rng; hashedCounter = p.counter;
    samplingBounce = ${nextDepth - 1}u; bounceIndex = samplingBounce;
    si.triangleIndex = p.triangle; si.instanceIndex = p.instance;
    first = false; query = true; event = i32(p.flags >> 16u); depth = ${nextDepth};
  }`;

// Only the nonempty-span predicate and original transmittance survive the camera segment.
export const primary = /* wgsl */ `  var cameraSpan: vec2f; var guideTr: f32;
  if (queue.resume != 0u) {
    let p = queue.paths[slot];
    cameraSpan.y = select(0.0, 1.0, (p.flags & ${positiveSpan}u) != 0u);
    guideTr = p.tr; (*outAux).albedo = p.albedo; (*outAux).normal = p.normal;
  } else {`;

export function coordinates(edge: number, mode: VolumeContinuation) {
  return /* wgsl */ `
  var coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
  if (queue.resume != 0u) {
    slot = globalId.x * ${edge}u + globalId.y;
    if (slot >= atomicLoad(&queue.count)) { return; }
    ${mode === 'count' ? 'atomicAdd(&queue.resumed, 1u);' : ''}
    let pixel = queue.paths[slot].pixel;
    let width = u32(outputSize.x);
    coord = vec2u(pixel % width, pixel / width);
  }`;
}
