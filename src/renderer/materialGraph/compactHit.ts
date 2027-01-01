import {INSTANCE_VEC4_STRIDE} from '../bvhAccel.js';
import {graphSlot} from '../continuationLayout.js';
import {uvProjectionConstants} from '../materialConstants.js';
import {vertexAttributeReaders} from '../wgsl/chunks/vertexAttributes.wgsl.js';
import uvProjectionWgsl from '../wgsl/chunks/uvProjection.wgsl.js';
import {runtimeVertexLayoutSource, WGPU_RUNTIME_VERTEX_CONSTANTS} from '../wgpuVertexLayout.js';
import {graphCategories, graphGeometry, GraphSource, type GraphIR} from './ir.js';

export interface CompactVertexConfig {
    compactVertices: boolean;
    runtimeVertexLayout?: boolean;
    hwrtIndexed?: boolean;
    constants?: Record<string, boolean | number>;
}

export interface GraphGeometryNeeds {
    uv: boolean;
    normal: boolean;
    frame: boolean;
}

const UV_CATEGORIES = new Set(['texcoord', 'gltf_normalmap']);
const NORMAL_CATEGORIES = new Set(['normal', 'gltf_normalmap', 'normalmap']);
const FRAME_CATEGORIES = new Set(['tangent', 'bitangent', 'gltf_normalmap', 'normalmap']);

export function graphGeometryNeeds(structures: readonly GraphIR[], frames: boolean): GraphGeometryNeeds {
    let uv = false, normal = false, frame = false;
    for (const g of structures) {
        for (let i = 0; i < g.nodes.length; i += 5) {
            const cat = graphCategories[g.nodes[i]];
            if (UV_CATEGORIES.has(cat)) uv = true;
            if (NORMAL_CATEGORIES.has(cat)) normal = true;
            if (frames && FRAME_CATEGORIES.has(cat)) frame = true;
        }
        for (let j = 0; j < g.inputs.length; j += 5) {
            if (g.inputs[j + 2] !== GraphSource.Geometry) continue;
            const geom = graphGeometry[g.inputs[j + 3]];
            if (geom === 'texcoord') uv = true;
            else if (geom === 'normal') normal = true;
            else if (frames && (geom === 'tangent' || geom === 'bitangent')) frame = true;
        }
    }
    if (frame) { uv = true; normal = true; }
    return {uv, normal, frame};
}

const anisotropyAxesHelper = /* wgsl */ `
fn mx_anisotropy_axes(normal: vec3f, dp1: vec3f, dp2: vec3f, duv1: vec2f, duv2: vec2f, input: vec4f) -> mat2x3f {
  let determinant = duv1.x * duv2.y - duv1.y * duv2.x;
  var t = input.xyz;
  var b = vec3f(0.0);
  var sign = select(input.w, 0.0, abs(input.w) > 1.5);
  if (abs(determinant) > 1e-12) {
    let dt = (dp1 * duv2.y - dp2 * duv1.y) / determinant;
    let db = (dp2 * duv1.x - dp1 * duv2.x) / determinant;
    if (dot(t, t) < 1e-8) { t = dt; }
    if (sign == 0.0) { sign = select(1.0, -1.0, dot(cross(normal, dt), db) < 0.0); }
  }
  t -= normal * dot(normal, t);
  if (dot(t, t) < 1e-8) {
    let signZ = select(-1.0, 1.0, normal.z >= 0.0);
    let factor = -1.0 / (signZ + normal.z);
    let xy = normal.x * normal.y * factor;
    t = vec3f(1.0 + signZ * normal.x * normal.x * factor, signZ * xy, -signZ * normal.x);
    b = vec3f(xy, signZ + normal.y * normal.y * factor, -normal.y);
  }
  else { t = normalize(t); b = normalize(cross(normal, t)); }
  return mat2x3f(t, b * select(1.0, -1.0, sign < 0.0));
}
`;

const VERTEX_CONSTANT_KEYS: string[] = [
    ...WGPU_RUNTIME_VERTEX_CONSTANTS,
    'POSITION_OFF',
    'USE_UV1',
];

export function compactGraphPassDecls(needs: GraphGeometryNeeds, vertex: CompactVertexConfig, frames: boolean): string {
    if (!needs.uv && !needs.normal && !needs.frame) return '';
    const c = vertex.constants ?? {};
    const runtime = !!vertex.runtimeVertexLayout;
    const constDecls = VERTEX_CONSTANT_KEYS
        .filter(key => !(runtime && WGPU_RUNTIME_VERTEX_CONSTANTS.includes(key)))
        .map(key => {
            const val = c[key] ?? (key.startsWith('USE_') || key.startsWith('HAS_') || key.endsWith('_FLOAT') ? false : 0);
            return `const ${key} = ${typeof val === 'boolean' ? (val ? 'true' : 'false') : Number(val)};`;
        }).join('\n');
    const rtUniformDecl = runtime ? /* wgsl */ `
struct GraphVertexUniform {
  _pad: array<vec4u, 20>,
  vertexLayout0: vec4i,
  vertexLayout1: vec4i,
}
@group(2) @binding(1) var<uniform> rtUniform: GraphVertexUniform;
` : '';
    const triBindings = vertex.hwrtIndexed
        ? `@group(0) @binding(5) var<storage, read> mtTriangleRecords: array<u32>;`
        : `@group(0) @binding(0) var<storage, read> bvhBuffer: array<vec4f>;`;
    const attrBinding = vertex.compactVertices
        ? `@group(0) @binding(2) var<storage, read> attrBuffers: array<u32>;`
        : `@group(0) @binding(2) var<storage, read> attrBuffers: array<vec4f>;`;
    const indexFn = vertex.hwrtIndexed
        ? `fn mx_tri_indices(ins: i32, rec: i32) -> vec3i {
  return vec3i(i32(mtTriangleRecords[rec * 3]), i32(mtTriangleRecords[rec * 3 + 1]), i32(mtTriangleRecords[rec * 3 + 2])) + vec3i(bitcast<i32>(instancesBuffer[ins * ${INSTANCE_VEC4_STRIDE}].y));
}`
        : `fn mx_tri_indices(ins: i32, rec: i32) -> vec3i {
  return bitcast<vec3i>(bvhBuffer[rec].xyz) + vec3i(bitcast<i32>(instancesBuffer[ins * ${INSTANCE_VEC4_STRIDE}].y));
}`;
    const piDecl = needs.uv ? 'const PI = 3.14159265358979323846;\n' : '';
    let code = /* wgsl */ `
${constDecls}
${piDecl}${rtUniformDecl}
${triBindings}
${attrBinding}
${vertexAttributeReaders(vertex.compactVertices, frames)}
${indexFn}
${needs.uv ? uvProjectionWgsl : ''}
${needs.frame ? anisotropyAxesHelper : ''}
`;
    if (runtime) code = runtimeVertexLayoutSource(code);
    return code;
}

export function compactGraphPassLoad(needs: GraphGeometryNeeds): string {
    if (!needs.uv && !needs.normal && !needs.frame) {
        return /* wgsl */ `  let mx_uv = vec2f(0.0);
  let mx_uv1 = vec2f(0.0);
  let mx_n = vec3f(0.0, 0.0, 1.0);
  let mx_gt = vec3f(1.0, 0.0, 0.0);
  let mx_gb = vec3f(0.0, 1.0, 0.0);`;
    }
    return /* wgsl */ `  let mx_idx = mx_tri_indices(instance, (*h).triangle);
  let mx_bary = vec3f((*h).bx, (*h).by, 1.0 - (*h).bx - (*h).by);
  let mx_w2l_m = mx_w2l(instance);
  let mx_l2w_m = mx_l2w(instance);
  let mx_fallback = bitcast<i32>(instancesBuffer[instance * ${INSTANCE_VEC4_STRIDE}].z) >> 8;
  let mx_mat = materialsBuffer[mx_fallback];
  let mx_uvProj = i32(mx_mat.uvProjection);
  var mx_localN = vec3f(0.0, 0.0, 1.0);
  if (${needs.normal || needs.frame ? 'true' : 'mx_uvProj > 0'}) {
    mx_localN = normalize(mx_bary.x * vertexNormal(mx_idx.x) + mx_bary.y * vertexNormal(mx_idx.y) + mx_bary.z * vertexNormal(mx_idx.z));
  }
  let mx_n = ${needs.normal ? 'normalize(transpose(mat3x3<f32>(mx_w2l_m[0].xyz, mx_w2l_m[1].xyz, mx_w2l_m[2].xyz)) * mx_localN)' : 'vec3f(0.0, 0.0, 1.0)'};
${needs.uv ? /* wgsl */ `  var mx_uv0 = vec2f(0.0); var mx_uv1v = vec2f(0.0); var mx_uv2 = vec2f(0.0);
  var mx_uv = vec2f(0.0); var mx_uv1 = vec2f(0.0);
  if (USE_UV) {
    mx_uv0 = vertexUv(mx_idx.x); mx_uv1v = vertexUv(mx_idx.y); mx_uv2 = vertexUv(mx_idx.z);
    mx_uv = mx_bary.x * mx_uv0 + mx_bary.y * mx_uv1v + mx_bary.z * mx_uv2;
    if (USE_UV1) {
      mx_uv1 = mx_bary.x * vertexUv1(mx_idx.x) + mx_bary.y * vertexUv1(mx_idx.y) + mx_bary.z * vertexUv1(mx_idx.z);
    }
  }
  if (mx_uvProj > 0) {
    let mx_localPos = (mx_w2l_m * vec4f((*h).position, 1.0)).xyz;
    mx_uv = projectUV(mx_uvProj, mx_localPos, mx_localN);
    mx_uv1 = mx_uv;
  }
  mx_uv = mx_uv * mx_mat.uvScale;
  mx_uv1 = mx_uv1 * mx_mat.uvScale;
  if (mx_uvProj == ${uvProjectionConstants.triplanar}) { mx_uv = fract(mx_uv); }` : '  let mx_uv = vec2f(0.0); let mx_uv1 = vec2f(0.0);'}
${needs.frame ? /* wgsl */ `  let mx_p0 = vertexPosition(mx_idx.x); let mx_p1 = vertexPosition(mx_idx.y); let mx_p2 = vertexPosition(mx_idx.z);
  var mx_inT = vec4f(0.0);
  if (USE_TANGENT) {
    mx_inT = mx_bary.x * vertexTangent(mx_idx.x) + mx_bary.y * vertexTangent(mx_idx.y) + mx_bary.z * vertexTangent(mx_idx.z);
  }
  let mx_axes = mx_anisotropy_axes(mx_localN, mx_p0 - mx_p2, mx_p1 - mx_p2, mx_uv0 - mx_uv2, mx_uv1v - mx_uv2, mx_inT);
  let mx_gt = normalize((mx_l2w_m * vec4f(mx_axes[0], 0.0)).xyz);
  let mx_gb = normalize((mx_l2w_m * vec4f(mx_axes[1], 0.0)).xyz);` : '  let mx_gt = vec3f(1.0, 0.0, 0.0); let mx_gb = vec3f(0.0, 1.0, 0.0);'}`;
}

export function compactIntersectRestoreWgsl(): string {
    return /* wgsl */ `  var isHit = false; var hitInsIdx = -1; var resolvedMat = -1;
  var hitPosition: vec3f; var hitNormal: vec3f; var hitBarycentric: vec3f;
  if (graphReady) {
    let h = &${graphSlot('graphLast-1u')};
    hitInsIdx = (*h).instance; let triIdx = (*h).triangle; let hitT = (*h).distance;
    hitBarycentric = vec3f((*h).bx, (*h).by, 1.0 - (*h).bx - (*h).by);
    let w2l = mat4x4<f32>(instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 1], instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 2],
      instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 3], instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 4]);
    hitPosition = (w2l * vec4f(ray.o, 1.0)).xyz + hitT * (w2l * vec4f(ray.d, 0.0)).xyz;
    hitIndex = bitcast<vec3i>(bvhBuffer[triIdx].xyz) + vec3i(bitcast<i32>(instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE}].y));
    hitTri = Triangle(vertexPosition(hitIndex.x), vertexPosition(hitIndex.y), vertexPosition(hitIndex.z));
    hitNormal = normalize(cross(hitTri.p1 - hitTri.p0, hitTri.p2 - hitTri.p0));
    (*si).rayT = hitT; (*si).sourceOrder = (*h).source; (*si).triangleIndex = triIdx;
    resolvedMat = (*h).material; isHit = true;
  } else {`;
}

export function compactIntersectDeferWgsl(compactVertices: boolean): string {
    return /* wgsl */ `    if (isHit) {
      let queuedFallback = i32(unpackMaterialIndex(bitcast<i32>(instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE}].z)).x);
      resolvedMat = resolveSurfaceMaterialIndex(queuedFallback, hitIndex, hitBarycentric${compactVertices ? ', (*si).triangleIndex' : ''});
      if (materialsBuffer[resolvedMat]._padding1 != 0.0) {
        let l2w = mat4x4<f32>(instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 5], instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 6],
          instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 7], instancesBuffer[hitInsIdx * ${INSTANCE_VEC4_STRIDE} + 8]);
        (*si).hit = true; (*si).instanceIndex = hitInsIdx; (*si).materialIndex = resolvedMat;
        (*si).barycentrics = hitBarycentric.xy; (*si).position = (l2w * vec4f(hitPosition, 1.0)).xyz;
        return;
      }
    }
  }`;
}
