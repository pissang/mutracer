import {guideVmfSource} from './query.wgsl.js';
import {GUIDE_THREADS, guideSpatialBindings} from './spatial.wgsl.js';

// Weighted MAP-EM, parallax and adaptation follow the pinned OpenPGL
// ParallaxAwareVonMisesFisherWeightedEMFactory and VMMChiSquareComponent*
// (Apache-2.0): https://github.com/OpenPathGuidingLibrary/openpgl/tree/6a759d09b186d69085e958a526e365444a4c366c/openpgl/directional/vmm
export function guideDirectionalSource(capacity: number) {
  return guideSpatialBindings(capacity) + guideVmfSource + /* wgsl */ `
override EM_ITERATIONS: u32 = 100u;
override MIN_SAMPLES_FOR_SPLITTING: u32 = 4000u;
override MIN_SAMPLES_FOR_MERGING: u32 = 8000u;
override MAX_COMPONENTS: u32 = GUIDE_MAX_K;
const MIN_PDF = 1e-16;
const EPSILON = 1.1920929e-7;
const MAX_KAPPA = 320000.0;
const MAX_COSINE = 0.999996875;
const ALL_COMPONENTS = 0xffffffffu;
const REDUCTION_WIDTH = 8u;

struct FitComponent {
  mean: vec3f,
  kappa: f32,
  weight: f32,
  normalizer: f32,
  cosine: f32,
  distanceToSource: f32,
  previous: vec4f,
  moments: vec4f,
  distanceWeight: f32,
  errorSum: f32,
  errorCount: f32,
}
struct PreparedSample {
  direction: vec3f,
  distanceToSource: f32,
  weight: f32,
  pdf: f32,
}

var<workgroup> components: array<FitComponent, GUIDE_MAX_K>;
var<workgroup> reduced: array<vec4f, GUIDE_MAX_K>;
var<workgroup> reduction: array<vec4f, ${GUIDE_THREADS * 8}>;
var<workgroup> scalarResult: vec4f;
var<workgroup> componentCount: u32;
var<workgroup> sampleCount: u32;
var<workgroup> priorSamples: f32;
var<workgroup> overallSamples: f32;
var<workgroup> partialPriorOverall: f32;
var<workgroup> splitFluence: f32;
var<workgroup> historyWeight: f32;
var<workgroup> mostRecentWeight: f32;
var<workgroup> selectedMask: u32;
var<workgroup> terminate: u32;
var<workgroup> initialFit: u32;
var<workgroup> splitCounter: u32;
var<workgroup> mergeCounter: u32;
var<workgroup> pivot: vec3f;
var<workgroup> minDistance: f32;

fn kappaFor(meanCosine: f32) -> f32 {
  let squared = meanCosine * meanCosine;
  let kappa = min(MAX_KAPPA, meanCosine * (3.0 - squared) / max(1e-8, 1.0 - squared));
  return select(kappa, 0.0, kappa < 0.001);
}

fn setDirection(c: ptr<function, FitComponent>, direction: vec3f, cosine: f32) {
  (*c).mean = direction;
  (*c).cosine = min(MAX_COSINE, cosine);
  (*c).kappa = kappaFor((*c).cosine);
  (*c).normalizer = guideVmfNormalization((*c).kappa);
}

fn density(c: FitComponent, direction: vec3f) -> f32 {
  return c.weight * guideVmfPdf(c.mean, c.kappa, c.normalizer, direction);
}

fn componentDensities(direction: vec3f, count: u32, densities: ptr<function, array<f32, GUIDE_MAX_K>>) -> f32 {
  var total = 0.0;
  for (var k = 0u; k < count; k++) {
    let value = density(components[k], direction);
    (*densities)[k] = value;
    total += value;
  }
  return total;
}

fn sampleAt(base: u32, i: u32) -> PreparedSample {
  let sample = guideReadSample(work.ordered[base + i]);
  let dir = guideUnpackDirection(sample.direction);
  let distanceToSource = max(minDistance, sample.distanceToSource);
  if (sample.distanceToSource > 0.0 && sample.distanceToSource < 1e30) {
    let delta = (sample.position - pivot) + dir * distanceToSource;
    let len = length(delta);
    if (len > EPSILON) { return PreparedSample(delta / len, len, sample.weight, sample.pdf); }
  }
  return PreparedSample(dir, max(distanceToSource, EPSILON), sample.weight, sample.pdf);
}

// Lanes visit the canonically ordered region with fixed strides. Reduce eight
// components at a time so the workgroup stays within the portable 16 KiB limit.
fn reduceComponents(lane: u32, count: u32, partial: ptr<function, array<vec4f, GUIDE_MAX_K>>) {
  for (var base = 0u; base < count; base += REDUCTION_WIDTH) {
    let width = min(REDUCTION_WIDTH, count - base);
    for (var k = 0u; k < width; k++) {
      reduction[k * THREADS + lane] = (*partial)[base + k];
    }
    workgroupBarrier();
    for (var stride = THREADS / 2u; stride > 0u; stride /= 2u) {
      if (lane < stride) {
        for (var k = 0u; k < width; k++) {
          let i = k * THREADS + lane;
          reduction[i] += reduction[i + stride];
        }
      }
      workgroupBarrier();
    }
    if (lane < width) { reduced[base + lane] = reduction[lane * THREADS]; }
    workgroupBarrier();
  }
}

fn reduceScalar(lane: u32, local: vec4f) {
  reduction[lane] = local;
  workgroupBarrier();
  for (var stride = THREADS / 2u; stride > 0u; stride /= 2u) {
    if (lane < stride) { reduction[lane] += reduction[lane + stride]; }
    workgroupBarrier();
  }
  if (lane == 0u) { scalarResult = reduction[0]; }
  workgroupBarrier();
}

fn initialize(region: u32, count: u32) {
  sampleCount = count;
  let historyCount = field.regions[region].componentCount;
  initialFit = u32(historyCount == 0u);
  let initialComponents = min(MAX_COMPONENTS, 16u);
  componentCount = select(historyCount, initialComponents, initialFit != 0u);
  let decay = pow(0.25, f32(field.regions[region].splits));
  priorSamples = field.regions[region].trainingCount * decay;
  overallSamples = field.regions[region].overallSamples;
  historyWeight = field.regions[region].historyWeight * decay;
  splitCounter = field.regions[region].splitSamples;
  mergeCounter = field.regions[region].mergeSamples;
  pivot = select(field.regions[region].pivot, field.regions[region].positionMean, count > 0u);
  let variance = field.regions[region].positionM2 / f32(max(field.regions[region].sampleCount, 1u));
  minDistance = 9.0 * sqrt(sqrt(max(EPSILON, dot(variance, variance))));
  let shift = field.regions[region].pivot - pivot;
  for (var k = 0u; k < componentCount; k++) {
    var c: FitComponent;
    if (initialFit != 0u) {
      let z = 1.0 - (2.0 * f32(k) + 1.0) / f32(initialComponents);
      let phi = 2.0 * GUIDE_PI * (f32(k) / 1.618033988749895);
      let sinTheta = sqrt(1.0 - z * z);
      c.mean = vec3f(cos(phi) * sinTheta, sin(phi) * sinTheta, z);
      c.kappa = 5.0;
      c.cosine = 1.0 / tanh(5.0) - 0.2;
      c.weight = 1.0 / f32(initialComponents);
      c.normalizer = guideVmfNormalization(5.0);
    } else {
      let previous = field.regions[region].history[k] * decay;
      let dist = field.regions[region].distances[k];
      let mean = field.regions[region].means[k];
      c.mean = guideParallax(mean, dist, shift);
      c.kappa = field.regions[region].kappas[k];
      c.cosine = field.regions[region].meanCosines[k];
      c.weight = field.regions[region].weights[k];
      c.normalizer = field.regions[region].inverseAreas[k];
      c.distanceToSource = dist;
      if (dist > 0.0 && length(shift) >= EPSILON) { c.distanceToSource = length(mean * dist + shift); }
      let magnitude = length(previous.xyz);
      c.previous = vec4f(magnitude * guideParallax(previous.xyz / max(1e-30, magnitude), dist, shift), previous.w);
      c.distanceWeight = field.regions[region].distanceWeights[k] * decay;
      c.moments = field.regions[region].splitMoments[k] * decay;
      c.errorSum = field.regions[region].splitErrors[k] * decay;
      c.errorCount = field.regions[region].splitCounts[k] * decay;
    }
    components[k] = c;
  }
}

fn fitEM(lane: u32, base: u32, n: u32, requestedMask: u32, partial: bool) {
  if (lane == 0u) { selectedMask = requestedMask; }
  workgroupBarrier();
  var previousLog = 0.0;
  var inverseLastLog = 1.0;
  var normalizedWeight = 0.0;
  for (var iteration = 0u; iteration < EM_ITERATIONS; iteration++) {
    let count = workgroupUniformLoad(&componentCount);
    var accumulated: array<vec4f, GUIDE_MAX_K>;
    var unassigned = vec4f(0.0);
    var logLikelihood = 0.0;
    for (var i = lane; i < n; i += THREADS) {
      let sample = sampleAt(base, i);
      var densityByComponent: array<f32, GUIDE_MAX_K>;
      let pdf = componentDensities(sample.direction, count, &densityByComponent);
      let value = vec4f(sample.direction, 1.0) * sample.weight;
      if (pdf <= MIN_PDF) {
        unassigned += value;
        continue;
      }
      logLikelihood += sample.weight * log(pdf);
      for (var k = 0u; k < count; k++) {
        accumulated[k] += value * (densityByComponent[k] / pdf);
      }
    }
    reduceComponents(lane, count, &accumulated);
    reduceScalar(lane, vec4f(logLikelihood, 0.0, 0.0, 0.0));
    if (lane == 0u) {
      let currentLog = scalarResult.x;
      terminate = u32(iteration > 0u && abs(currentLog - previousLog) * inverseLastLog < 0.005);
      if (iteration > 0u) {
        previousLog = currentLog;
        inverseLastLog = 1.0 / max(1e-30, abs(currentLog));
      }
    }
    workgroupBarrier();
    reduceScalar(lane, unassigned);
    if (lane == 0u) {
      if (scalarResult.w > 0.0 && count < MAX_COMPONENTS) {
        var c: FitComponent;
        c.mean = vec3f(0.0, 0.0, 1.0);
        components[count] = c;
        reduced[count] = scalarResult;
        componentCount = count + 1u;
        selectedMask |= 1u << count;
      }
      var total = 0.0;
      for (var k = 0u; k < componentCount; k++) { total += reduced[k].w; }
      mostRecentWeight = total;
      normalizedWeight = select(1.0, f32(n) / max(total, EPSILON), total > EPSILON);
      let previousN = select(priorSamples, 0.0, partial);
      let previousOverall = select(overallSamples, partialPriorOverall, partial);
      let currentRatio = f32(n) / (f32(n) + previousN);
      var frozen = 0.0;
      var moving = 0.0;
      for (var k = 0u; k < componentCount; k++) {
        if ((selectedMask & (1u << k)) != 0u) {
          let previous = select(components[k].previous.w, 0.0, partial);
          let weight = 0.01 + reduced[k].w * normalizedWeight + previous;
          components[k].weight = weight;
          moving += weight;
        } else {
          frozen += components[k].weight;
        }
      }
      for (var k = 0u; k < componentCount; k++) {
        if ((selectedMask & (1u << k)) == 0u) { continue; }
        var c = components[k];
        c.weight *= (1.0 - frozen) / max(1e-30, moving);
        let now = reduced[k].xyz / max(reduced[k].w, 1e-30);
        let old = c.previous.xyz / max(c.previous.w, 1e-30);
        let resultant = now * currentRatio + old * (1.0 - currentRatio);
        let len = length(resultant);
        let effective = c.weight * (f32(n) + previousOverall);
        setDirection(&c, select(c.mean, resultant / max(len, 1e-30), len > 0.0), len * effective / (effective + 0.2));
        components[k] = c;
      }
    }
    if (workgroupUniformLoad(&terminate) != 0u) { break; }
  }
  if (lane == 0u) {
    for (var k = 0u; k < componentCount; k++) {
      if ((selectedMask & (1u << k)) != 0u) {
        components[k].previous = select(components[k].previous, vec4f(0.0), partial) + reduced[k] * normalizedWeight;
        if (partial) { components[k].distanceWeight = 0.0; }
      }
    }
    if (partial) {
      partialPriorOverall += f32(n);
      priorSamples = 0.0;
      for (var k = 0u; k < componentCount; k++) { priorSamples += components[k].previous.w; }
    } else {
      priorSamples += f32(n);
      overallSamples += f32(n);
      historyWeight += mostRecentWeight;
      partialPriorOverall = overallSamples;
      splitFluence = historyWeight / max(priorSamples, 1e-30);
    }
  }
  workgroupBarrier();
}

fn estimateDistances(lane: u32, base: u32, n: u32, count: u32, reset: bool) {
  var result: array<vec4f, GUIDE_MAX_K>;
  for (var i = lane; i < n; i += THREADS) {
    let sample = sampleAt(base, i);
    var p: array<f32, GUIDE_MAX_K>;
    let pdf = componentDensities(sample.direction, count, &p);
    if (pdf <= MIN_PDF) { continue; }
    for (var k = 0u; k < count; k++) {
      let w = sample.weight * (p[k] / pdf) * (p[k] / max(components[k].weight, 1e-30));
      result[k] += vec4f(w, w / sample.distanceToSource, 0.0, 0.0);
    }
  }
  reduceComponents(lane, count, &result);
  if (lane < count) {
    var c = components[lane];
    let oldWeight = select(c.distanceWeight, 0.0, reset);
    let inverseDistance = select(0.0, oldWeight / max(c.distanceToSource, 1e-30), c.distanceToSource > 0.0);
    let total = reduced[lane].y + inverseDistance;
    c.distanceWeight = oldWeight + reduced[lane].x;
    c.distanceToSource = select(0.0, c.distanceWeight / max(total, 1e-30), total > EPSILON || (!reset && total > 0.0));
    components[lane] = c;
  }
  workgroupBarrier();
}

// OpenPGL uses Embree's orthonormal frame for the projected split statistics.
// https://github.com/OpenPathGuidingLibrary/openpgl/blob/6a759d09b186d69085e958a526e365444a4c366c/third-party/embreeSrc/common/math/linearspace3.h
fn splitFrame(mu: vec3f) -> mat3x3f {
  let a = vec3f(0.0, mu.z, -mu.y);
  let b = vec3f(-mu.z, 0.0, mu.x);
  let x = normalize(select(b, a, dot(a, a) > dot(b, b)));
  return mat3x3f(x, normalize(cross(mu, x)), mu);
}

fn tangentLog(direction: vec3f) -> vec2f {
  let angle = acos(clamp(direction.z, -1.0, 1.0));
  let sine = sin(angle);
  if (angle <= 0.0 || abs(sine) <= EPSILON) { return vec2f(0.0); }
  return direction.xy * (angle / sine);
}

fn tangentExp(offset: vec2f) -> vec3f {
  let squared = dot(offset, offset);
  if (squared <= EPSILON) { return vec3f(0.0, 0.0, 1.0); }
  let angle = sqrt(squared);
  return vec3f(offset * (sin(angle) / angle), cos(angle));
}

fn secondMoments(p: vec2f) -> vec3f {
  return vec3f(p.x * p.x, p.y * p.y, p.x * p.y);
}

fn estimateSplit(lane: u32, base: u32, n: u32, count: u32, reset: bool) {
  var moments: array<vec4f, GUIDE_MAX_K>;
  var errors: array<vec4f, GUIDE_MAX_K>;
  let estimate = max(1e-30, splitFluence);
  for (var i = lane; i < n; i += THREADS) {
    let sample = sampleAt(base, i);
    var p: array<f32, GUIDE_MAX_K>;
    let pdf = componentDensities(sample.direction, count, &p);
    if (pdf <= MIN_PDF) { continue; }
    let rel = sample.weight * sample.pdf / (estimate * pdf) - 1.0;
    for (var k = 0u; k < count; k++) {
      let assigned = p[k] / pdf;
      let local = (transpose(splitFrame(components[k].mean)) * sample.direction).xy;
      moments[k] += vec4f(secondMoments(local), 1.0) * (assigned * sample.weight);
      let error = select(0.0, p[k] * rel * rel / max(sample.pdf, 1e-30), assigned > EPSILON);
      errors[k] += vec4f(error, 1.0, 0.0, 0.0);
    }
  }
  reduceComponents(lane, count, &moments);
  if (lane < count) {
    components[lane].moments = select(components[lane].moments, vec4f(0.0), reset) + reduced[lane];
  }
  reduceComponents(lane, count, &errors);
  if (lane < count) {
    components[lane].errorSum = select(components[lane].errorSum, 0.0, reset) + reduced[lane].x;
    components[lane].errorCount = select(components[lane].errorCount, 0.0, reset) + reduced[lane].y;
  }
  workgroupBarrier();
}

fn splitComponent(index: u32) -> bool {
  var first = components[index];
  if (first.kappa >= MAX_KAPPA * 0.9 || !(first.moments.w > 0.0)) { return false; }
  let covariance = first.moments.xyz / first.moments.w;
  let difference = covariance.x - covariance.y;
  let spread = sqrt(difference * difference + 4.0 * covariance.z * covariance.z) * 0.5;
  if (!(spread > 1e-8)) { return false; }
  let eigenvalue = (covariance.x + covariance.y) * 0.5 + spread;
  var eigenvector = vec2f(-covariance.z, covariance.x - eigenvalue);
  let squared = dot(eigenvector, eigenvector);
  if (squared > EPSILON) { eigenvector *= inverseSqrt(squared); }
  let offset = eigenvector * eigenvalue * 0.5;
  let local = tangentExp(offset);
  let frame = splitFrame(first.mean);
  let cosine = first.cosine / max(1e-8, abs(local.z));
  first.weight *= 0.5;
  first.distanceWeight *= 0.5;
  first.moments = vec4f(0.0);
  first.errorSum = 0.0;
  first.errorCount = 0.0;
  var second = first;
  setDirection(&first, frame * local, cosine);
  setDirection(&second, frame * vec3f(-local.xy, local.z), cosine);
  let mass = first.previous.w * 0.5;
  first.previous = vec4f(first.mean * (first.cosine * mass), mass);
  second.previous = vec4f(second.mean * (second.cosine * mass), mass);
  components[index] = first;
  components[componentCount] = second;
  componentCount++;
  return true;
}

fn splitCandidates() {
  let count = componentCount;
  var visited = 0u;
  selectedMask = 0u;
  while (componentCount < MAX_COMPONENTS) {
    var best = 0.5;
    var index = GUIDE_MAX_K;
    for (var k = 0u; k < count; k++) {
      let score = components[k].errorSum / max(1.0, components[k].errorCount);
      if ((visited & (1u << k)) == 0u && score > best) {
        best = score;
        index = k;
      }
    }
    if (index == GUIDE_MAX_K) { break; }
    visited |= 1u << index;
    let child = componentCount;
    if (splitComponent(index)) { selectedMask |= (1u << index) | (1u << child); }
  }
}

fn combinedComponent(a: FitComponent, b: FitComponent) -> FitComponent {
  let weight = a.weight + b.weight;
  let resultant = (a.mean * (a.weight * a.cosine) + b.mean * (b.weight * b.cosine)) / weight;
  let len = length(resultant);
  var merged = a;
  setDirection(&merged, select(a.mean, resultant / max(1e-30, len), len > 0.0), len);
  merged.weight = weight;
  return merged;
}

fn integratedQuotient(a: FitComponent, b: FitComponent, merged: FitComponent) -> f32 {
  let natural = a.kappa * a.mean + b.kappa * b.mean - merged.kappa * merged.mean;
  let norm = length(natural);
  let logIntegral = log(a.normalizer) + log(b.normalizer) -
    log(merged.normalizer) - log(guideVmfNormalization(norm)) +
    (norm + merged.kappa - a.kappa - b.kappa);
  return exp(min(logIntegral, 80.0));
}

fn mergeCost(a: FitComponent, b: FitComponent) -> f32 {
  let m = combinedComponent(a, b);
  let x = a.weight / m.weight;
  let y = b.weight / m.weight;
  let chiSquare = x * x * integratedQuotient(a, a, m) + y * y * integratedQuotient(b, b, m) +
    2.0 * x * y * integratedQuotient(a, b, m);
  return m.weight * (chiSquare - 1.0);
}

fn mergeComponents() {
  while (componentCount > 4u) {
    var cost = 0.025;
    var first = GUIDE_MAX_K;
    var second = GUIDE_MAX_K;
    for (var a = 0u; a < componentCount; a++) {
      if (components[a].errorCount <= 0.0) { continue; }
      for (var b = a + 1u; b < componentCount; b++) {
        if (components[b].errorCount <= 0.0) { continue; }
        let candidate = mergeCost(components[a], components[b]);
        if (candidate < cost) {
          cost = candidate;
          first = a;
          second = b;
        }
      }
    }
    if (first == GUIDE_MAX_K) { break; }
    let a = components[first];
    let b = components[second];
    var merged = combinedComponent(a, b);
    let x = a.weight / merged.weight;
    let y = b.weight / merged.weight;
    merged.distanceToSource = x * a.distanceToSource + y * b.distanceToSource;
    merged.distanceWeight = a.distanceWeight + b.distanceWeight;
    merged.previous = a.previous + b.previous;
    let frame = transpose(splitFrame(merged.mean));
    let covA = a.moments.xyz / max(a.moments.w, EPSILON) + secondMoments(tangentLog(frame * a.mean));
    let covB = b.moments.xyz / max(b.moments.w, EPSILON) + secondMoments(tangentLog(frame * b.mean));
    let total = a.moments.w + b.moments.w;
    merged.moments = vec4f((covA * x + covB * y) * total, total);
    merged.errorCount = x * a.errorCount + y * b.errorCount;
    merged.errorSum = (a.errorSum / a.errorCount + b.errorSum / b.errorCount) * merged.errorCount;
    components[first] = merged;
    componentCount--;
    components[second] = components[componentCount];
  }
}

fn publishFit(region: u32) {
  field.regions[region].pivot = pivot;
  field.regions[region].componentCount = componentCount;
  field.regions[region].trainingCount = priorSamples;
  field.regions[region].overallSamples = overallSamples;
  field.regions[region].historyWeight = historyWeight;
  field.regions[region].splitSamples = splitCounter;
  field.regions[region].mergeSamples = mergeCounter;
  for (var k = 0u; k < componentCount; k++) {
    let c = components[k];
    field.regions[region].history[k] = c.previous;
    field.regions[region].distanceWeights[k] = c.distanceWeight;
    field.regions[region].splitMoments[k] = c.moments;
    field.regions[region].splitErrors[k] = c.errorSum;
    field.regions[region].splitCounts[k] = c.errorCount;
    field.regions[region].means[k] = c.mean;
    field.regions[region].meanCosines[k] = c.cosine;
    field.regions[region].kappas[k] = c.kappa;
    field.regions[region].weights[k] = c.weight;
    field.regions[region].inverseAreas[k] = c.normalizer;
    field.regions[region].distances[k] = c.distanceToSource;
  }
}

fn publishFluence(region: u32, count: u32, batchWeight: f32) {
  // Directional EM can renormalize its effective count during a partial
  // refit. The scalar mean tracks all observations with the same decay on
  // its numerator and denominator, including zero-radiance samples.
  // The first excluded priority gives the inclusion probability for each
  // retained pool. These factors correct the scalar estimate across pools
  // with unequal sampling rates without changing the fitted distribution.
  let positiveScale = guideInverseKeepRate(TRAIN_VOLUME);
  let zeroScale = guideInverseKeepRate(TRAIN_VOLUME + 2u);
  let batchCount = f32(count) * positiveScale + f32(atomicLoad(&work.buckets[region].zeroCount)) * zeroScale;
  let decay = pow(0.25, f32(field.regions[region].splits));
  let previousCount = field.regions[region].fluenceSampleCount * decay;
  let effectiveCount = previousCount + batchCount;
  let previousWeight = field.regions[region].fluence * previousCount;
  field.regions[region].fluenceSampleCount = effectiveCount;
  field.regions[region].fluence = (previousWeight + batchWeight * positiveScale) / max(effectiveCount, 1e-30);
  field.regions[region].splits = 0u;
}

@compute @workgroup_size(64)
fn fit(@builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) lane: u32) {
  let region = work.fitRegions[group.x];
  let base = guideBatchOffset(region);
  if (lane == 0u) {
    let count = work.buckets[region].batch.count;
    initialize(region, count);
  }
  let n = workgroupUniformLoad(&sampleCount);
  let initial = workgroupUniformLoad(&initialFit) != 0u;
  if (n == 0u) {
    if (lane == 0u) {
      if (!initial) { publishFit(region); }
      publishFluence(region, n, 0.0);
    }
    return;
  }
  fitEM(lane, base, n, ALL_COMPONENTS, false);
  if (initial) {
    estimateDistances(lane, base, n, workgroupUniformLoad(&componentCount), true);
    loop {
      let count = workgroupUniformLoad(&componentCount);
      estimateSplit(lane, base, n, count, true);
      if (count == MAX_COMPONENTS) { break; }
      if (lane == 0u) { splitCandidates(); }
      let mask = workgroupUniformLoad(&selectedMask);
      if (mask == 0u) { break; }
      fitEM(lane, base, n, mask, true);
    }
    if (lane == 0u) { mergeComponents(); }
  } else {
    estimateSplit(lane, base, n, workgroupUniformLoad(&componentCount), false);
    if (lane == 0u) {
      splitCounter += n;
      mergeCounter += n;
      selectedMask = 0u;
      if (splitCounter >= MIN_SAMPLES_FOR_SPLITTING) {
        splitCandidates();
        splitCounter = 0u;
      }
    }
    let mask = workgroupUniformLoad(&selectedMask);
    if (mask != 0u && n >= MIN_SAMPLES_FOR_SPLITTING) { fitEM(lane, base, n, mask, true); }
    if (lane == 0u && mergeCounter >= MIN_SAMPLES_FOR_MERGING) {
      mergeComponents();
      mergeCounter = 0u;
    }
  }
  estimateDistances(lane, base, n, workgroupUniformLoad(&componentCount), initial);
  // Include even observations that EM could not assign to a component.
  var batchWeight = 0.0;
  for (var i = lane; i < n; i += THREADS) {
    batchWeight += guideReadSample(work.ordered[base + i]).weight;
  }
  reduceScalar(lane, vec4f(batchWeight, 0.0, 0.0, 0.0));
  if (lane == 0u) {
    publishFit(region);
    publishFluence(region, n, scalarResult.x);
  }
}
`;
}
