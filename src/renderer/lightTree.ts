import type {AnalyticLightState} from './analyticLightState.js';
import {getLightDirection, getSpotLightShapingFluxFactor} from './lightsData.js';
import {TREE_TEXELS} from './lightConstants.js';

const stride = TREE_TEXELS * 4;

// A parallel preorder over the cached intersection bounds. The left child
// immediately follows its parent. The right link partitions the leaf indices
// for PDF replay. Negative links identify the original light, including dark
// sources. Distant lights occupy their own branch with no distance falloff.
export function buildLightTree(bounds: Float32Array, lights: AnalyticLightState[]) {
  const count = bounds[bounds.length - 4];
  const distant: number[] = [];
  for (let i = 0; i < lights.length; i++) {
    if (lights[i].type === 'DirectionalLight') distant.push(i);
  }
  const mixed = count > 0 && distant.length > 0;
  const offset = Number(mixed);
  const at = (node: number) => node * stride;
  const treeStart = at(2 * lights.length - 1);
  const data = new Float32Array(treeStart + bounds.length);
  data.set(bounds, treeStart);

  function leaf(node: number, index: number) {
    const p = at(node), light = lights[index];
    data[p + 5] = -1 - index;
    if (light.type === 'SphereLight' || light.type === 'DirectionalLight' || light.type === 'CylinderLight') return;
    data.set(getLightDirection(light), p + 8);
    // Convert integrated power to axial intensity relative to an isotropic
    // emitter. The enclosing sphere widens the angular test in the shader.
    if (light.type === 'SpotLight') {
      data[p + 6] = 1 / Math.max(getSpotLightShapingFluxFactor(light), 1e-6);
      data[p + 7] = Math.cos(light.innerAngle * Math.PI / 180);
      data[p + 11] = Math.cos(light.outerAngle * Math.PI / 180);
    } else {
      data[p + 6] = 4;
      data[p + 7] = -1;
      data[p + 11] = light.type === 'RectLight' ? Math.cos(light.spread * Math.PI / 2) : 0;
    }
  }

  function branch(node: number, right: number) {
    const p = at(node);
    data[p + 5] = right;
    // Enclose both emission cones. Heterogeneous or omnidirectional
    // subtrees use the full sphere. Never tighten bounds based on power.
    const a = at(node + 1), b = at(right);
    if (!data[a + 6] || !data[b + 6]) return;
    const axis = [0, 1, 2].map(k => data[a + 8 + k] + data[b + 8 + k]);
    const length = Math.hypot(...axis);
    if (length < 1e-6) return;
    const gap = Math.acos(Math.min(length / 2, 1));
    const angle = Math.acos(Math.min(data[a + 11], data[b + 11])) + gap;
    if (angle >= Math.PI) return;
    data.set(axis.map(x => x / length), p + 8);
    data[p + 11] = Math.cos(angle);
    data[p + 6] = 2 / Math.max(1 - data[p + 11], 1e-6);
    data[p + 7] = data[p + 11];
  }

  // Merge the child cones bottom-up without changing the cached hit links.
  for (let i = count - 1; i >= 0; i--) {
    const node = i + offset, p = at(node), b = i * 8;
    let diagonal2 = 0;
    for (let k = 0; k < 3; k++) {
      const lo = bounds[b + k], hi = bounds[b + k + 4];
      data[p + k] = (lo + hi) * 0.5;
      diagonal2 += (hi - lo) ** 2;
    }
    data[p + 3] = Math.sqrt(diagonal2) * 0.5;
    const link = bounds[b + 3];
    if (link < 0) {
      leaf(node, -link - 1);
      data[treeStart + b + 7] = node;
    } else {
      const skip = bounds[b + 8 + 3];
      branch(node, skip < 0 ? node + 2 : offset + skip);
    }
  }

  function emitDistant(node: number, begin: number, end: number) {
    data[at(node) + 3] = -1;
    if (end - begin === 1) return leaf(node, distant[begin]);
    const mid = (begin + end) >> 1, right = node + 2 * (mid - begin);
    emitDistant(node + 1, begin, mid);
    emitDistant(right, mid, end);
    branch(node, right);
  }
  if (distant.length) emitDistant(count + offset, 0, distant.length);
  if (mixed) branch(0, count + offset);
  return data;
}

// Only the upload copy receives weights. Geometry and cone bounds remain
// cached across intensity, color, environment and emissive-mesh changes.
export function writeTreeWeights(data: Float32Array, start: number, end: number, pmfs: number[], otherMass: number) {
  const base = start * 4;
  for (let i = 2 * pmfs.length - 2; i >= 0; i--) {
    const p = base + i * stride + 4, link = data[p + 1];
    data[p] = link < 0 ? pmfs[-link - 1] : data[p + stride] + data[base + link * stride + 4];
  }
  const header = (end - 1) * 4;
  data[header + 1] = start;
  data[header + 2] = pmfs.reduce((sum, pmf) => sum + pmf, 0);
  data[header + 3] = otherMass;
}
