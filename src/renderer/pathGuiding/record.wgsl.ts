import {
  GUIDE_DIRECT_SAMPLE, GUIDE_NEXT_VOLUME_SAMPLE, GUIDE_TRACE_RECORD_LIMIT, GUIDE_VOLUME_SAMPLE
} from './layout.js';

// Path suffix reconstruction follows OpenPGL's PrepareSamples (Apache-2.0):
// https://github.com/OpenPathGuidingLibrary/openpgl/blob/6a759d09b186d69085e958a526e365444a4c366c/openpgl/data/PathSegmentDataStorage.h
export function guideRecordSource(maximumEvents: number, volume: boolean, uniformOverflow = false, alphaBranches = false) {
  return /* wgsl */ `
const GUIDE_PATH_CAPACITY = ${maximumEvents + 1}u;
const GUIDE_DIRECT_SAMPLE = ${GUIDE_DIRECT_SAMPLE}u;
const GUIDE_VOLUME_SAMPLE = ${GUIDE_VOLUME_SAMPLE}u;
const GUIDE_NEXT_VOLUME_SAMPLE = ${GUIDE_NEXT_VOLUME_SAMPLE}u;
const GUIDE_VERTEX_SMOOTH = 8u;
const GUIDE_VERTEX_COLLECT = 16u;

struct GuideVertex {
  position: vec3f,
  pdf: f32,
  transmittance: vec3f,
  survival: f32,
  scattering: vec3f,
  distanceScale: f32,
  scattered: vec3f,
  flags: u32,
  direct: vec3f,
  direction: u32,
}

var<private> guideVertices: array<GuideVertex, ${maximumEvents + 1}>;
var<private> guideVertexCount: u32;
${uniformOverflow ? /* wgsl */ `
var<private> guideRecordPixel: vec2u;
var<private> guideRecordPathIndex: u32;

fn guideGroupsPerChunk(workgroupSide: u32) -> u32 {
  let events = min(u32(max(rtUniform.bounces, 0)) * 3u, GUIDE_PATH_CAPACITY - 1u);
  return ${GUIDE_TRACE_RECORD_LIMIT}u / (workgroupSide * workgroupSide * max(events, 1u) * ${alphaBranches ? 2 : 1}u);
}

fn guideRecordPriority(event: u32) -> u32 {
  let pixel = guideRecordPixel.x + guideRecordPixel.y * u32(rtUniform.outputSize.x);
  let stream = sampleHash(rtUniform.sequenceSeed + 0x364f3affu) ^ sampleHash(pixelSampleIndex);
  let localEvent = guideRecordPathIndex * GUIDE_PATH_CAPACITY + event;
  return sampleHash(pixel ^ sampleHash(stream ^ sampleHash(localEvent))) & (GUIDE_PRIORITY_RANGE - 1u);
}
` : ''}

fn guideBeginVertex(position: vec3f, transmittance: vec3f, volume: bool) {
  if (guideTrace.header.recording == 0u || guideVertexCount == GUIDE_PATH_CAPACITY) { return; }
  let index = guideVertexCount;
  guideVertices[index] = GuideVertex();
  guideVertices[index].position = position;
  guideVertices[index].transmittance = transmittance;
  guideVertices[index].survival = 1.0;
  guideVertices[index].distanceScale = 1.0;
  guideVertices[index].flags = select(0u, GUIDE_VOLUME_SAMPLE, volume);
  guideVertexCount = index + 1u;
}

fn guideNee(value: vec3f) {
  if (guideVertexCount > 0u) { guideVertices[guideVertexCount - 1u].scattered += value; }
}

fn guideEmission(value: vec3f, misWeight: f32) {
  if (guideVertexCount == 0u) { return; }
  let index = guideVertexCount - 1u;
  guideVertices[index].direct += misWeight * value;
  if (any(value > vec3f(0.0))) { guideVertices[index].flags |= GUIDE_DIRECT_SAMPLE; }
}

fn guideTerminal(position: vec3f, value: vec3f, misWeight: f32) {
  if (guideVertexCount > 0u && guideVertices[guideVertexCount - 1u].pdf > 0.0) {
    guideBeginVertex(position, vec3f(1.0), false);
  }
  guideEmission(value, misWeight);
}

fn guideScatter(direction: vec3f, pdf: f32, roughness: f32, delta: bool, scattering: vec3f, distanceScale: f32) {
  if (guideVertexCount == 0u) { return; }
  let index = guideVertexCount - 1u;
  guideVertices[index].direction = guidePackDirection(direction);
  guideVertices[index].pdf = pdf;
  guideVertices[index].flags |= select(0u, GUIDE_VERTEX_SMOOTH, delta || roughness < 0.3) |
    select(0u, GUIDE_VERTEX_COLLECT, !delta && roughness > 0.01);
  guideVertices[index].scattering = scattering;
  guideVertices[index].distanceScale = distanceScale;
}

fn guideRoulette(survival: f32) {
  if (guideVertexCount > 0u) { guideVertices[guideVertexCount - 1u].survival = survival; }
}

fn guideAppend(sample: GuideSample${uniformOverflow ? ', priority: u32' : ''}) {
  if (!(sample.weight >= 0.0 && sample.weight < 3.402823e38 && sample.distanceToSource > 0.0 &&
      all(abs(sample.position) < vec3f(1e30)))) { return; }
${uniformOverflow ? /* wgsl */ `
  let pool = guidePool(sample);
  if (priority >= GUIDE_PRIORITY_RANGE - guideTrace.header.dropped[pool]) { return; }
  atomicAdd(&guideTrace.header.pools[pool], 1u);
  let index = atomicAdd(&guideTrace.header.count, 1u);
  var ranked = sample;
  ranked.flags |= priority << 3u;
  guideTrace.records[index] = ranked;
` : /* wgsl */ `
  let index = atomicAdd(&guideTrace.header.count, 1u);
  if (index < arrayLength(&guideTrace.records)) { guideTrace.records[index] = sample; }
`}}

fn guideFinishPath() {
  var distanceThroughChain = 0.0;
  for (var i = i32(guideVertexCount) - 2; i >= 0; i--) {
    let vertex = guideVertices[i];
    let next = guideVertices[i + 1];
    let distanceToSource = min(2.0 * RAY_MAX_DISTANCE, distance(vertex.position, next.position) + distanceThroughChain);
    distanceThroughChain = select(0.0, distanceToSource * vertex.distanceScale, (vertex.flags & GUIDE_VERTEX_SMOOTH) != 0u);
    if (${volume ? '' : '(vertex.flags & GUIDE_VOLUME_SAMPLE) != 0u || '}(vertex.flags & GUIDE_VERTEX_COLLECT) == 0u || !(vertex.pdf > 0.0)) { continue; }
${uniformOverflow ? /* wgsl */ `
    let priority = guideRecordPriority(u32(i));
    let pool = vertex.flags & GUIDE_VOLUME_SAMPLE;
    if (priority >= GUIDE_PRIORITY_RANGE - min(guideTrace.header.dropped[pool], guideTrace.header.dropped[pool + 2u])) { continue; }
` : '    if (atomicLoad(&guideTrace.header.count) >= arrayLength(&guideTrace.records)) { continue; }\n'}    var throughput = vec3f(1.0);
    var incident = vec3f(0.0);
    for (var j = i + 1; j < i32(guideVertexCount); j++) {
      let endpoint = guideVertices[j];
      throughput *= endpoint.transmittance;
      let clamped = min(throughput, vec3f(10.0));
      incident += clamped * endpoint.scattered;
      incident += clamped * endpoint.direct;
      throughput = select(vec3f(0.0), throughput * endpoint.scattering / max(endpoint.survival, 1e-30),
        endpoint.survival > 0.0);
    }
    let pdf = max(vertex.pdf, 0.01);
    let nextVolume = select(0u, GUIDE_NEXT_VOLUME_SAMPLE, (next.flags & GUIDE_VOLUME_SAMPLE) != 0u);
    let direct = select(0u, GUIDE_DIRECT_SAMPLE, (next.flags & GUIDE_DIRECT_SAMPLE) != 0u &&
      all(next.transmittance * next.scattered <= vec3f(0.0)));
    let weight = max(0.0, max(incident.x, max(incident.y, incident.z))) / pdf;
    let flags = (vertex.flags & GUIDE_VOLUME_SAMPLE) | nextVolume | direct;
    let sample = GuideSample(vertex.position, weight, vertex.direction, pdf, distanceToSource, flags);
    guideAppend(sample${uniformOverflow ? ', priority' : ''});
  }
${uniformOverflow && alphaBranches ? '  guideRecordPathIndex += u32(guideVertexCount != 0u);\n' : ''}  guideVertexCount = 0u;
}
`;
}
