import {ADJACENT_ROWS_BIT} from '../WGPUSceneFeatures.js';

export const QUEUED_TILES = 2;

export function activeCoordinates(edge: number, material = false) {
  return /* wgsl */ `
  var coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
${material ? `  // Group neighbouring rows within complete bands of queue partitions.
  // The partial band keeps its original interleaved order and capacity.
  if ((rtUniform.sceneFeatureFlags & ${ADJACENT_ROWS_BIT}u) != 0u) {
    let rows = u32(scaleOffset.y);
    let band = ${edge}u;
    let top = (globalId.y / band) * band * rows;
    if (top + band * rows <= u32(outputSize.y)) {
      coord.y = top + u32(scaleOffset.w) * band + globalId.y % band;
    }
  }` : ''}
  if (rtUniform.adaptiveSampling == ${QUEUED_TILES}) {
    let edge = ${edge}u;
    let grid = vec2u(scaleOffset.xy);
    let slot = (globalId.x / edge) * grid.x * grid.y + u32(scaleOffset.w) * grid.x + u32(scaleOffset.z);
    let width = u32(outputSize.x);
    let tile = u32(textureLoad(adaptiveSampleTargets, vec2i(i32(slot % width), i32(slot / width)), 0).r);
    let columns = width / edge;
    coord = vec2u(tile % columns, tile / columns) * edge + (globalId.xy % vec2u(edge));
  }`;
}
