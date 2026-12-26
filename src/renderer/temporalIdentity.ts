import type MeshState from '../scene/MeshState.js';

// The primary key is object:12, material:12, instance:8. Reserve the
// all-ones object for a miss. Keep the original revision/depth word intact.
// Reflection keys have no material. Reserve the all-ones pair for the sky
// and the remaining all-ones objects for analytic light indices.
const idBits = 12, idMask = (1 << idBits) - 1;
const instanceCount = 2 ** (32 - 2 * idBits);
const endpointBits = 16, endpointMask = (1 << endpointBits) - 1;
export const idPlanes = 2, endpointPlanes = 3;
export const keyLimits = {idMask, instanceCount, endpointMask, idPlanes, endpointPlanes};
export const wideKeyBytes = 16;
export type KeyLayout = {ids: boolean; endpoints: boolean};

export function compactKeys(scene: {meshes: MeshState[]; lights: unknown[]}, slots: number, maxLayers: number): KeyLayout {
  let ids = slots * idPlanes <= maxLayers;
  let endpoints = slots * endpointPlanes <= maxLayers && scene.lights.length <= endpointMask;
  for (const mesh of scene.meshes) {
    const count = mesh.instanceData?.count ?? 1;
    if (mesh.aovId >= idMask || count > instanceCount || mesh.materials.some(m => m.aovId > idMask)) ids = false;
    if (mesh.aovId >= endpointMask || count > endpointMask + 1) endpoints = false;
    if (!ids && !endpoints) break;
  }
  return {ids, endpoints};
}

export const packKeyWGSL = /* wgsl */ `
fn packKey(id: vec3u) -> u32 {
  return (id.x & ${idMask}u) | (id.z << ${idBits}u) | (id.y << ${2 * idBits}u);
}
`;
export const packEndpointWGSL = /* wgsl */ `
fn packEndpoint(id: vec2u) -> u32 {
  return (id.x & ${endpointMask}u) | (id.y << ${endpointBits}u);
}
`;

// One rgba32uint layer or consecutive r32uint planes per slot. All readers
// use the logical frame capacity, including across a mid-shot promotion.
export const readKeyWGSL = /* wgsl */ `
fn readKey(tex: texture_2d_array<u32>, at: vec2i, slot: u32, slots: u32) -> vec4u {
  if (textureNumLayers(tex) == slots) { return textureLoad(tex, at, slot, 0); }
  let layer = slot * ${idPlanes}u;
  let k = textureLoad(tex, at, layer, 0).x;
  let id = vec3u(k & ${idMask}u, k >> ${2 * idBits}u, (k >> ${idBits}u) & ${idMask}u);
  return vec4u(select(id, vec3u(0xffffffffu), id.x == ${idMask}u), textureLoad(tex, at, layer+1u, 0).x);
}
`;
export const readEndpointWGSL = /* wgsl */ `
fn readEndpoint(tex: texture_2d_array<u32>, at: vec2i, slot: u32, slots: u32) -> vec4u {
  if (textureNumLayers(tex) == slots) { return textureLoad(tex, at, slot, 0); }
  let layer = slot * ${endpointPlanes}u;
  let k = textureLoad(tex, at, layer, 0).x;
  let obj = k & ${endpointMask}u;
  return vec4u(select(obj, 0xffffffffu, obj == ${endpointMask}u),
    select(k >> ${endpointBits}u, 0xffffffffu, k == 0xffffffffu),
    textureLoad(tex, at, layer+1u, 0).x, textureLoad(tex, at, layer+2u, 0).x);
}
`;

export function expandKeysWGSL(endpoint: boolean) {
  return /* wgsl */ `
@group(0) @binding(0) var src: texture_2d_array<u32>;
@group(0) @binding(1) var dst: texture_storage_2d_array<rgba32uint, write>;
${endpoint ? readEndpointWGSL : readKeyWGSL}
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= textureDimensions(dst))) { return; }
  let value = ${endpoint ? 'readEndpoint' : 'readKey'}(src, vec2i(g.xy), g.z, textureNumLayers(dst));
  textureStore(dst, vec2i(g.xy), g.z, value);
}`;
}
