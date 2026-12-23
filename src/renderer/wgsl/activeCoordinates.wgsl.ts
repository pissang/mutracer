export const QUEUED_TILES = 2;

export function activeCoordinates(edge: number) {
  return /* wgsl */ `
  var coord = globalId.xy * vec2u(scaleOffset.xy) + vec2u(scaleOffset.zw);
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
