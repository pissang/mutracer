import {GROUP, HWRT_BINDING} from './layout.js';
import {WORKGROUP_SIZE} from '../../src/renderer/continuationLayout.js';

// The Metal pipeline selects the checked entry. Other devices use main and
// need neither the probe AS nor its storage binding. Early returns from the
// integrator must not bypass the workgroup rendezvous.
export function samplingEntry(edge = WORKGROUP_SIZE, emission = false): string {
  const size = emission ? '64' : `${edge}, ${edge}, 1`;
  return /* wgsl */ `
@group(${GROUP.OUTPUT}) @binding(${HWRT_BINDING.PROBE}) var mtProbe: acceleration_structure;
@group(${GROUP.OUTPUT}) @binding(${HWRT_BINDING.MISS}) var<storage, read_write> mtMiss: atomic<u32>;

fn mtCheckHit() {
  var query: ray_query;
  rayQueryInitialize(&query, mtProbe, RayDesc(5u, 255u, 0., 4., vec3f(0., 0., 1.), vec3f(0., 0., -1.)));
  while rayQueryProceed(&query) {}
  if rayQueryGetCommittedIntersection(&query).kind == RAY_QUERY_INTERSECTION_NONE {
    atomicOr(&mtMiss, 1u);
  }
}

@compute @workgroup_size(${size})
fn main(@builtin(global_invocation_id) id: vec3u) { mtSample(id); }

${checkedEntry('mtChecked', 'mtSample', size)}${emission ? '' :
    checkedEntry('mtAov', 'aovTracePixel') + checkedEntry('mtAovCenter', 'aovTraceCenterPixel')}
fn mtSample(${emission ? 'id' : 'globalId'}: vec3u)`;
}

function checkedEntry(entry: string, pixel: string, size = `${WORKGROUP_SIZE}, ${WORKGROUP_SIZE}`) {
  return /* wgsl */ `@compute @workgroup_size(${size})
fn ${entry}(@builtin(global_invocation_id) id: vec3u, @builtin(local_invocation_index) lane: u32) {
  if lane == 0u { mtCheckHit(); }
  workgroupBarrier();
  ${pixel}(id);
  workgroupBarrier();
  if lane == 0u { mtCheckHit(); }
}
`;
}
