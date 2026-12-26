import {temporalGuideWGSL} from './temporalKernels.js';

export const createComposePackWGSL = (windowedGuides: boolean, interactiveAlbedo = false) => /* wgsl */ `${temporalGuideWGSL}
struct Frame { size: vec2u, samples: u32, guideSlot: u32 }
@group(0) @binding(0) var<uniform> frame: Frame;
@group(0) @binding(1) var<storage,read> accumulated: array<vec4f>;
@group(0) @binding(2) var guides: texture_2d_array<u32>;
@group(0) @binding(3) var<storage,read_write> color: array<vec4f>;
@group(0) @binding(4) var<storage,read_write> albedo: array<vec4f>;
@group(0) @binding(5) var<storage,read_write> normal: array<vec4f>;${windowedGuides ? `
@group(0) @binding(6) var<storage,read> windowAlbedo: array<vec4f>;
@group(0) @binding(7) var<storage,read> windowNormal: array<vec4f>;` : interactiveAlbedo ? `
@group(0) @binding(6) var<storage,read> albedoHistory: array<vec2u>;` : ''}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy>=frame.size)) {return;}
  let at=vec2i(g.xy); let rgba=accumulated[g.y*frame.size.x+g.x];
  let guide=textureLoad(guides,at,i32(${interactiveAlbedo ? '0u' : 'frame.guideSlot'}),0).xy; let alb=temporalGuideAlbedo(guide);
  let n=f32(frame.samples); let hit=floor(alb.a*n+0.5); let dst=(frame.size.y-1-g.y)*frame.size.x+g.x;
  color[dst]=vec4f(rgba.rgb*select(n,hit,hit>0.0),rgba.a*n);
  ${windowedGuides ? `// Current-frame coverage still controls beauty and presentation.
  let src=g.y*frame.size.x+g.x;
  albedo[dst]=vec4f(windowAlbedo[src].rgb*n,hit);
  normal[dst]=vec4f(windowNormal[src].rgb*n,n);` : `${interactiveAlbedo ? `let packed=albedoHistory[(frame.guideSlot*frame.size.y+g.y)*frame.size.x+g.x];
  let base=vec3f(unpack2x16float(packed.x),unpack2x16float(packed.y).x);
  albedo[dst]=vec4f(base*n,hit);` : 'albedo[dst]=vec4f(alb.rgb*n,hit);'}
  normal[dst]=vec4f(temporalGuideNormal(guide)*n,n);`}
}`;
export const composePackWGSL = createComposePackWGSL(false);
const coverageGroupSize = 64;
export const motionCoverageBytes = (pixels: number) => Math.ceil(pixels / coverageGroupSize) * 4;

export function motionCoverageGrid(bytes: number, limit: number): [number, number] {
  const groups = bytes / 4;
  return [Math.min(groups, limit), Math.ceil(groups / limit)];
}

export const motionCoverageWGSL = /* wgsl */ `
@group(0) @binding(0) var<storage,read> position: array<vec4u>;
struct Counts { values: array<atomic<u32>> }
@group(0) @binding(1) var<storage,read_write> counts: Counts;
@compute @workgroup_size(${coverageGroupSize}) fn main(@builtin(local_invocation_index) lane: u32,
    @builtin(workgroup_id) group: vec3u, @builtin(num_workgroups) grid: vec3u) {
  let bucket = group.y * grid.x + group.x;
  let pixel = bucket * ${coverageGroupSize}u + lane;
  if (pixel < arrayLength(&position) && bitcast<f32>(position[pixel].w) > 0.5) { atomicAdd(&counts.values[bucket], 1u); }
}`;
