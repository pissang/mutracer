import {graphSlot} from '../continuationLayout.js';

export const QUERY_LAYERS = 32;

// A query traces its own camera ray. Recreate that ray from the original
// pixel on resume, including the AOV sample's jitter and lens coordinates.
export function queryCoordinates(width: string, offset = '') {
  return /* wgsl */ `
  var coord = id.xy${offset};
  if (graphQ.resume != 0u) {
    let ticket = graphQ.first + graphLane(id);
    if (ticket >= graphQ.attempted) { return; }
    let slot = graphIndex(ticket);
    let linear = ${graphSlot('slot')}.pixel;
    coord = vec2u(linear % ${width}, linear / ${width});
    graphLast = slot + 1u;
    graphFast = true;
    graphReady = true;
  }
  rasterIndex = coord.x + coord.y * ${width};`;
}

// Negative layers distinguish query hits from the paired guide's initial
// ticket. A cutout can immediately reuse its slot for the next hit.
export function queryIntersection(queued: boolean, depth: boolean) {
  const pointer = depth ? '&si' : 'si';
  const miss = depth ? 'return;' : 'return false;';
  const intersect = `intersectScene(ray, ${pointer}, 0, false, false, ${depth ? 'true' : 'layer == 0'});
    if (!${depth ? 'si' : '(*si)'}.hit) { ${miss} }`;
  const loop = `for (var layer = 0; layer < ${QUERY_LAYERS}; layer++) {`;
  if (!queued) return loop + '\n    ' + intersect;
  return /* wgsl */ `${loop}
    if (graphReady) {
      layer = -1 - ${graphSlot('graphLast-1u')}.layer;
      restoreSurface(${pointer}, ray);
    } else {
      ${intersect}
      if (saveSurface(${pointer}, -1)) {
        ${graphSlot('graphSave-1u')}.layer = -1 - layer;
        ${miss}
      }
    }`;
}
