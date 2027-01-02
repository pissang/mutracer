/** Editing kernels read the existing compact attribute layout at dispatch time.
 * Packing and the specialized/native readers keep their current layouts. */
const offsets = ['ATTR_STRIDE', 'NORMAL_OFF', 'UV_OFF', 'UV1_OFF', 'COLOR_OFF', 'TANGENT_OFF', 'MATERIALINDEX_OFF'];
const flags = ['HAS_VERTEX_UV', 'HAS_VERTEX_TANGENT', 'HAS_TRIANGLE_MATERIAL', 'COLOR_FLOAT', 'NORMAL_FLOAT', 'USE_VERTEX_COLOR'] as const;
export const WGPU_RUNTIME_VERTEX_CONSTANTS = [...offsets, ...flags, 'USE_UV', 'USE_TANGENT'];

export function packWgpuVertexLayout(constants: Record<string, boolean | number>, output: Int32Array) {
  offsets.forEach((name, i) => {output[i] = Number(constants[name] ?? 0);});
  let bits = 0, bit = 1;
  for (const name of flags) {
    if (constants[name]) bits |= bit;
    bit <<= 1;
  }
  output[7] = bits;
}

export function runtimeVertexFlag(name: typeof flags[number]) {
  return `((rtUniform.vertexLayout1.w & ${1 << flags.indexOf(name)}) != 0)`;
}

export function runtimeVertexLayoutSource(source: string) {
  const expressions: Record<string, string> = {};
  offsets.forEach((name, i) => {expressions[name] = /* wgsl */ `rtUniform.${i < 4 ? 'vertexLayout0' : 'vertexLayout1'}.${'xyzw'[i % 4]}`;});
  for (const name of flags) {expressions[name] = runtimeVertexFlag(name);}
  expressions.USE_UV = expressions.HAS_VERTEX_UV;
  expressions.USE_TANGENT = expressions.HAS_VERTEX_TANGENT;
  return source.replace(new RegExp(`\\b(?:${WGPU_RUNTIME_VERTEX_CONSTANTS.join('|')})\\b`, 'g'), name => expressions[name]);
}
