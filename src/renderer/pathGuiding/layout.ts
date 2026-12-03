const scalar = ['u32', 4, 4] as const;
const real = ['f32', 4, 4] as const;
const vector = ['vec3f', 12, 16] as const;
const vector4 = ['vec4f', 16, 16] as const;
type LayoutType = readonly [source: string, bytes: number, alignment: number];

function aligned(offset: number, alignment: number) {
  return Math.ceil(offset / alignment) * alignment;
}

function array(type: LayoutType, count: number): LayoutType {
  return [`array<${type[0]}, ${count}>`, aligned(type[1], type[2]) * count, type[2]];
}

function record(name: string, fields: Record<string, LayoutType>) {
  let size = 0;
  let alignment = 1;
  const offsets: Record<string, number> = {};
  const declarations = Object.entries(fields).map(([key, [source, bytes, align]]) => {
    size = aligned(size, align);
    offsets[key] = size;
    size += bytes;
    alignment = Math.max(alignment, align);
    return `  ${key}: ${source},`;
  });
  const type: LayoutType = [name, aligned(size, alignment), alignment];
  return {type, offsets, source: `struct ${name} {\n${declarations.join('\n')}\n}\n`};
}

export const GUIDE_MAX_COMPONENTS = 32;
export const GUIDE_MAX_REGIONS = 1024;
export const GUIDE_MAX_NODES = 2 * GUIDE_MAX_REGIONS - 1;
export const GUIDE_LEAF = 3;
export const GUIDE_INVALID = 0xffffffff;
export const GUIDE_BINDING = 15;

export const guideNode = record('GuideNode', {
  axis: scalar, split: real, index: scalar, depth: scalar
});
export const guideRegion = record('GuideRegion', {
  pivot: vector, componentCount: scalar,
  sampleCount: scalar, zeroCount: scalar, splits: scalar, parentAxis: scalar,
  positionMean: vector, splitSamples: scalar,
  positionM2: vector, mergeSamples: scalar,
  lower: vector, fluence: real,
  upper: vector, trainingCount: real,
  weights: array(real, GUIDE_MAX_COMPONENTS),
  kappas: array(real, GUIDE_MAX_COMPONENTS),
  means: array(vector, GUIDE_MAX_COMPONENTS),
  inverseAreas: array(real, GUIDE_MAX_COMPONENTS),
  distances: array(real, GUIDE_MAX_COMPONENTS),
  meanCosines: array(real, GUIDE_MAX_COMPONENTS),
  history: array(vector4, GUIDE_MAX_COMPONENTS),
  distanceWeights: array(real, GUIDE_MAX_COMPONENTS),
  splitMoments: array(vector4, GUIDE_MAX_COMPONENTS),
  splitErrors: array(real, GUIDE_MAX_COMPONENTS),
  splitCounts: array(real, GUIDE_MAX_COMPONENTS),
  overallSamples: real, historyWeight: real, fluenceSampleCount: real
});
export const guideField = record('GuideField', {
  lower: vector, nodesUsed: scalar,
  upper: vector, regionsUsed: scalar,
  version: scalar, saturated: scalar,
  nodes: array(guideNode.type, GUIDE_MAX_NODES),
  regions: array(guideRegion.type, GUIDE_MAX_REGIONS)
});
export const GUIDE_FIELD_BYTES = guideField.type[1];
export const guideFieldSource = guideNode.source + guideRegion.source + guideField.source;

type Vec3 = readonly number[];
export interface GuideFieldSnapshot {
  version?: number;
  lower: Vec3;
  upper: Vec3;
  nodes: ({axis: number; split: number; left: number} | {region: number})[];
  regions: {
    pivot: Vec3;
    samples: number;
    components: {weight: number; kappa: number; direction: Vec3; distance: number}[];
  }[];
}

export function packGuideField(field: GuideFieldSnapshot) {
  if (field.nodes.length > GUIDE_MAX_NODES || field.regions.length > GUIDE_MAX_REGIONS)
    throw new RangeError('OpenPGL field exceeds the WebGPU capacity.');
  const data = new ArrayBuffer(GUIDE_FIELD_BYTES);
  const f32 = new Float32Array(data);
  const u32 = new Uint32Array(data);
  const fields = guideField.offsets;
  f32.set(field.lower, fields.lower / 4);
  f32.set(field.upper, fields.upper / 4);
  u32[fields.nodesUsed / 4] = field.nodes.length;
  u32[fields.regionsUsed / 4] = field.regions.length;
  u32[fields.version / 4] = field.version ?? 1;
  for (const [i, node] of field.nodes.entries()) {
    const offset = (fields.nodes + i * guideNode.type[1]) / 4;
    const n = guideNode.offsets;
    u32[offset + n.axis / 4] = 'axis' in node ? node.axis : GUIDE_LEAF;
    u32[offset + n.index / 4] = 'axis' in node ? node.left : node.region;
    if ('axis' in node) f32[offset + n.split / 4] = node.split;
  }
  for (const [i, region] of field.regions.entries()) {
    const offset = (fields.regions + i * guideRegion.type[1]) / 4;
    const r = guideRegion.offsets;
    if (region.components.length > GUIDE_MAX_COMPONENTS)
      throw new RangeError('OpenPGL mixture exceeds the WebGPU capacity.');
    f32.set(region.pivot, offset + r.pivot / 4);
    u32[offset + r.componentCount / 4] = region.components.length;
    u32[offset + r.sampleCount / 4] = region.samples;
    for (const [k, c] of region.components.entries()) {
      f32[offset + r.weights / 4 + k] = c.weight;
      f32[offset + r.kappas / 4 + k] = c.kappa;
      f32.set(c.direction, offset + r.means / 4 + 4 * k);
      f32[offset + r.inverseAreas / 4 + k] = c.kappa < 0.001 ? 1 / (4 * Math.PI) :
        c.kappa / (-2 * Math.PI * Math.expm1(-2 * c.kappa));
      f32[offset + r.distances / 4 + k] = c.distance;
    }
  }
  return data;
}

export const GUIDE_DEFAULT_CAPACITY = 2 ** 20;
export const GUIDE_MAX_SAMPLES = 2 ** 22;
export const GUIDE_SAMPLE_SPILL = 2 ** 20;
export const GUIDE_TRACE_RECORD_LIMIT = GUIDE_SAMPLE_SPILL * 3 / 4;
// The recorder packs a priority into the 29 bits above the three sample flags.
export const GUIDE_PRIORITY_RANGE = 2 ** 29;
export const guidePoolQuotas = (capacity: number, volume: boolean) => [
  capacity, volume ? Math.max(1, Math.floor(capacity / 16)) : 0,
  Math.max(1, Math.floor(capacity / 32)), volume ? Math.max(1, Math.floor(capacity / 128)) : 0
];
export const guidePoolCapacity = (capacity: number, volume: boolean) =>
  guidePoolQuotas(capacity, volume).reduce((sum, quota) => sum + quota, 0);
export const GUIDE_MAX_DEPTH = 32;
export const GUIDE_SAMPLES_PER_LEAF = 32000;
export const GUIDE_FIELD_STRIDE = aligned(GUIDE_FIELD_BYTES, 256);
export const GUIDE_VOLUME_SAMPLE = 1;
export const GUIDE_DIRECT_SAMPLE = 2;
export const GUIDE_NEXT_VOLUME_SAMPLE = 4;

export const guideSampleRecord = record('GuideSample', {
  position: vector, weight: real, direction: scalar, pdf: real, distanceToSource: real, flags: scalar
});
const atomic = ['atomic<u32>', 4, 4] as const;
export const guideSampleHeader = record('GuideSampleHeader', {
  count: atomic, recording: scalar, traceChunk: scalar, reserved: scalar,
  pools: array(atomic, 4), dropped: array(scalar, 4)
});
export const GUIDE_SAMPLE_HEADER_BYTES = guideSampleHeader.type[1];
export const GUIDE_SAMPLE_BYTES = guideSampleRecord.type[1];

export const guideSampleSource = guideSampleRecord.source + guideSampleHeader.source + /* wgsl */ `
struct GuideSamples {
  header: GuideSampleHeader,
  records: array<GuideSample>,
}

const GUIDE_PRIORITY_RANGE = ${GUIDE_PRIORITY_RANGE}u;

fn guidePool(sample: GuideSample) -> u32 {
  return (sample.flags & ${GUIDE_VOLUME_SAMPLE}u) + 2u * u32(sample.weight == 0.0);
}

fn guideOctSigns(p: vec2f) -> vec2f {
  return select(vec2f(-1.0), vec2f(1.0), p >= vec2f(0.0));
}

fn guidePackDirection(direction: vec3f) -> u32 {
  let p = direction / (abs(direction.x) + abs(direction.y) + abs(direction.z));
  return pack2x16snorm(select(p.xy, (vec2f(1.0) - abs(p.yx)) * guideOctSigns(p.xy), p.z < 0.0));
}

fn guideUnpackDirection(encoded: u32) -> vec3f {
  let p = unpack2x16snorm(encoded);
  let z = 1.0 - abs(p.x) - abs(p.y);
  return normalize(vec3f(select(p, (vec2f(1.0) - abs(p.yx)) * guideOctSigns(p), z < 0.0), z));
}
`;
