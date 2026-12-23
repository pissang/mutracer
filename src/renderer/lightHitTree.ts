import {matrixStorage} from '../math/storage.js';
import type {AnalyticLightState} from './analyticLightState.js';
import {buildLightTree} from './lightTree.js';
import {type LightSamplingMode, AUTO_LIGHT_TREE_MIN_COUNT, LIGHT_HIT_TREE_MIN_COUNT, TREE_MIN_LIGHTS, POINT_LIGHT_HIT_RADIUS} from './lightConstants.js';
import {getRectLightUOrV} from './lightsData.js';

interface Item {
  index: number;
  center: number[];
  extent: number[];
}

function halfSize(light: Exclude<AnalyticLightState, {type: 'DirectionalLight'}>) {
  if (light.type === 'RectLight') {
    const u = getRectLightUOrV(light, 0), v = getRectLightUOrV(light, 1);
    return [0, 1, 2].map(k => (Math.abs(u[k]) + Math.abs(v[k])) * 0.5);
  }
  // A bounding sphere also encloses the disk and cylinder at any orientation.
  const radius = light.type === 'CylinderLight' ? Math.hypot(light.length / 2, light.radius)
    : light.radius || POINT_LIGHT_HIT_RADIUS;
  return [radius, radius, radius];
}

// Preorder, two texels per node. A miss jumps to the first node after this
// subtree. A negative link encodes -(original light index + 1) at a leaf.
function emit(data: Float32Array, node: number, items: Item[]): number {
  const low = [Infinity, Infinity, Infinity], high = [-Infinity, -Infinity, -Infinity];
  for (const item of items) {
    for (let k = 0; k < 3; k++) {
      low[k] = Math.min(low[k], item.center[k] - item.extent[k]);
      high[k] = Math.max(high[k], item.center[k] + item.extent[k]);
    }
  }
  const at = node * 8;
  let axis = 0;
  for (let k = 0; k < 3; k++) {
    // Cover rounding of packed f32 light frames, including zero-thickness quads.
    const pad = 1e-6 * Math.max(1, Math.abs(low[k]), Math.abs(high[k]));
    data[at + k] = low[k] - pad;
    data[at + 4 + k] = high[k] + pad;
    if (high[k] - low[k] > high[axis] - low[axis]) axis = k;
  }
  if (items.length === 1) {
    data[at + 3] = -1 - items[0].index;
    return node + 1;
  }
  items.sort((a, b) => a.center[axis] - b.center[axis] || a.index - b.index);
  const mid = items.length >> 1;
  const right = emit(data, node + 1, items.slice(0, mid));
  const end = emit(data, right, items.slice(mid));
  data[at + 3] = end;
  return end;
}

// Keep only geometry values, never scene objects. Zero power changes the
// sampling distribution but does not remove a light's visible hit surface.
export class LightHitTree {
  private geometry = new Float64Array(0);
  private data = new Float32Array(0);

  private sampling?: Float32Array;
  private selected = false;

  constructor(private readonly mode: LightSamplingMode = 'alias') {}

  get spatial() { return this.selected; }

  update(lights: AnalyticLightState[], active = lights.length) {
    this.selected = lights.length >= TREE_MIN_LIGHTS &&
      (this.mode === 'tree' || (this.mode === 'auto' && active >= AUTO_LIGHT_TREE_MIN_COUNT));
    if (!this.selected && lights.length < LIGHT_HIT_TREE_MIN_COUNT) return undefined;
    if (this.geometryChanged(lights)) {
      this.data = this.buildBounds(lights);
      this.sampling = undefined;
    }
    if (!this.selected) return this.data;
    return this.sampling ??= buildLightTree(this.data, lights);
  }

  private buildBounds(lights: AnalyticLightState[]) {
    const items: Item[] = [];
    for (let i = 0; i < lights.length; i++) {
      const light = lights[i];
      if (light.type !== 'DirectionalLight') {
        const m = matrixStorage(light.transform);
        const center = [m[12], m[13], m[14]];
        items.push({index: i, center, extent: halfSize(light)});
      }
    }
    // The final texel immediately precedes the alias table. Directional lights
    // have no finite intersection, even when every source is directional.
    const nodes = Math.max(0, 2 * items.length - 1);
    const data = new Float32Array(nodes * 8 + 4);
    if (nodes) emit(data, 0, items);
    data[nodes * 8] = nodes;
    return data;
  }

  private geometryChanged(lights: AnalyticLightState[]) {
    // Shape, two dimensions and the full transform, including in-place edits.
    const stride = this.mode === 'alias' ? 19 : 21;
    let changed = this.geometry.length !== lights.length * stride;
    if (changed) this.geometry = new Float64Array(lights.length * stride);
    const g = this.geometry;
    for (let i = 0; i < lights.length; i++) {
      const light = lights[i], at = i * stride;
      const rect = light.type === 'RectLight';
      const kind = light.type === 'DirectionalLight' ? 0 : rect ? 1 : light.type === 'CylinderLight' ? 2 : 3;
      const dimensions = rect ? matrixStorage(light.size) : undefined;
      const a = light.type === 'DirectionalLight' ? 0 : rect ? dimensions![0] : light.radius;
      const b = rect ? dimensions![1] : light.type === 'CylinderLight' ? light.length : 0;
      if (g[at] !== kind || g[at + 1] !== a || g[at + 2] !== b) changed = true;
      g[at] = kind;
      g[at + 1] = a;
      g[at + 2] = b;
      if (this.mode !== 'alias') {
        // Distinguish shapes with equal hit bounds but different emission.
        const inner = light.type === 'SpotLight' ? light.innerAngle : rect ? light.spread : -1;
        const outer = light.type === 'SpotLight' ? light.outerAngle : light.type === 'DiskLight' ? -2 : -1;
        if (g[at + 19] !== inner || g[at + 20] !== outer) changed = true;
        g[at + 19] = inner;
        g[at + 20] = outer;
      }
      const transform = matrixStorage(light.transform);
      for (let k = 0; k < 16; k++) {
        const value = transform[k];
        if (g[at + 3 + k] !== value) changed = true;
        g[at + 3 + k] = value;
      }
    }
    return changed;
  }
}
