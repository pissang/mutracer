// Compact once after the pilot. A stable sort keeps spatially close tiles
// together within each tier. The live prefix shrinks monotonically.
export const QUEUED_TILES = 2;

export function activeTiles(counts: Uint32Array) {
  const order = Uint32Array.from(counts, (_, i) => i);
  order.sort((i, j) => counts[j] - counts[i]);
  return {
    order: Float32Array.from(order),
    remaining(sample: number) {
      let lo = 0, hi = order.length;
      while (lo < hi) {
        const m = (lo + hi) >>> 1;
        if (counts[order[m]] > sample) lo = m + 1;
        else hi = m;
      }
      return lo;
    }
  };
}

export type TileWork = ReturnType<typeof activeTiles>;
export type TileMap = {width: number; height: number; tileSize: number; counts: Uint32Array};
export type AdaptiveTargets = TileMap | {width: number; height: number; data: Float32Array};

export function expandTileCounts({width, height, tileSize, counts}: TileMap) {
  const columns = width / tileSize;
  const data = new Float32Array(width * height);
  for (let i = 0; i < counts.length; i++) {
    const pos = Math.floor(i / columns) * tileSize * width + i % columns * tileSize;
    for (let j = 0; j < tileSize; j++) data.fill(counts[i], pos + j * width, pos + j * width + tileSize);
  }
  return data;
}

// Preserve the existing timing scheduler's number of passes. Each pass
// visits a disjoint subsequence of the active workgroups for this sample.
export function tileDispatch(work: TileWork | undefined, sample: number, offset: ArrayLike<number>,
  width: number, height: number, edge: number) {
  if (!work) return [Math.ceil(width / offset[0]), Math.ceil(height / offset[1])];
  const first = offset[3] * offset[0] + offset[2];
  const groups = Math.max(0, Math.ceil((work.remaining(sample) - first) / (offset[0] * offset[1])));
  return [groups * edge, edge];
}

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
