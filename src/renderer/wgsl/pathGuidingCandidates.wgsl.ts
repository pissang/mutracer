import type {PathGuidingShaderOptions} from './pathGuiding.wgsl.js';

export function pathGuidingCandidatesWgsl(options: PathGuidingShaderOptions) {
  const target = !!options.target;
  const count = options.candidates!;
  return /* wgsl */ `
struct GuideCandidate {
  slot: u32,
  mass: f32,
${target ? '  center: vec3f,\n  size: f32,\n' : ''}}

var<private> guideCandidates: array<GuideCandidate, ${count}>;
var<private> guideCandidateCount: u32;
var<private> guideCandidateMass: f32;
var<private> guideCandidateConfidence: f32;
${target ? 'var<private> guideCandidateOrigin: vec3f;\nvar<private> guideCandidateNormal: vec3f;\n' : ''}
fn guideCandidateRandom(index: u32) -> vec4f {
  // Stateless dimensions independent of the light and continuation draws.
  // A suspended visibility query must not consume another random stream.
  let pixel = sampleSeed(samplingPixel.x, samplingPixel.y);
  let sequence = sampleSeed(pixelSampleIndex, rtUniform.sequenceSeed);
  let vertex = sampleSeed(samplingBounce, 0xa4d6f8b3u + index);
  let seed = sampleSeed(sampleSeed(pixel, sequence), vertex);
  let bits = vec4u(guideHash(seed ^ 0xb5297a4du), guideHash(seed ^ 0x68e31da4u),
    guideHash(seed ^ 0x1b56c4e9u), guideHash(seed ^ 0x9e3779b9u));
  return vec4f(bits >> vec4u(8u)) * (1.0 / 16777216.0);
}

fn guideLoadCandidates(position: vec3f, axis: u32, level: u32${target ? ', normal: vec3f' : ''}) {
  guideCandidateCount = 0u;
  guideCandidateMass = 0.0;
  guideCandidateConfidence = 0.0;
${target ? '  guideCandidateOrigin = position;\n  guideCandidateNormal = normal;\n' : ''}  let size = f32(${options.cellSize}) * f32(1u << level);
  var confidence = 0.0;
  // Stochastic spatial and level interpolation follow Alber, Hanika and
  // Dachsbacher (2025), doi:10.1145/3728296.
  for (var i = 0u; i < ${count}u; i++) {
    let random = guideCandidateRandom(i);
    let query = position + (random.xyz - 0.5) * size;
    var coarse = GUIDE_COARSE_CAPACITY > 0u && random.w < 0.25;
    var key = guideKey(query, axis, level + select(0u, 2u, coarse), f32(${options.cellSize}));
    var slot = guideFind(key, coarse);
    if (!coarse && GUIDE_COARSE_CAPACITY > 0u && !guideReady(slot)) {
      coarse = true;
      key = guideKey(query, axis, level + 2u, f32(${options.cellSize}));
      slot = guideFind(key, true);
    }
    if (!guideReady(slot)) { continue; }
    let mass = guideVmfMoments(slot, 0u).y + guideVmfMoments(slot, 1u).y;
    if (mass <= 0.0) { continue; }
${target ? '    let querySize = select(size, size * 4.0, coarse);\n' : ''}    guideCandidates[guideCandidateCount] = GuideCandidate(slot, mass${target ? ', guideCellCenter(query, querySize), querySize' : ''});
    guideCandidateCount++;
    guideCandidateMass += mass;
    confidence += mass${(options.kappaPrior ?? 0) > 0 ? '' : ` * smoothstep(f32(GUIDE_MIN_SAMPLES),
      f32(GUIDE_FULL_SAMPLES), f32(guidingCells[slot].samples))`}${options.adaptive ?
      ' * smoothstep(0.04, 0.65, guidingCells[slot].distribution.concentration)' : ''};
  }
  if (guideCandidateMass > 0.0) { guideCandidateConfidence = confidence / guideCandidateMass; }
}

fn guideCandidatePdf(direction: vec3f) -> f32 {
  var density = 0.0;
  for (var i = 0u; i < guideCandidateCount; i++) {
    let candidate = guideCandidates[i];
    density += candidate.mass * guidePdf(candidate.slot, direction${target ? ', GuideQueryFrame(guideCandidateOrigin, guideCandidateNormal, candidate.center, candidate.size)' : ''});
  }
  return density / guideCandidateMass;
}

fn guideSampleCandidate(random: vec2f) -> vec3f {
  let draw = random.x * guideCandidateMass;
  var previous = 0.0;
  var selected = 0u;
  var remapped = 0.0;
  for (var i = 0u; i < guideCandidateCount; i++) {
    let mass = guideCandidates[i].mass;
    selected = i;
    remapped = clamp((draw - previous) / mass, 0.0, 0.99999994);
    previous += mass;
    if (draw < previous) { break; }
  }
  let candidate = guideCandidates[selected];
  return guideSample(candidate.slot, vec2f(remapped, random.y)${target ?
    ', GuideQueryFrame(guideCandidateOrigin, guideCandidateNormal, candidate.center, candidate.size)' : ''});
}
`;
}
