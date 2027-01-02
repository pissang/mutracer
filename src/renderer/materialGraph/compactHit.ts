import {INSTANCE_VEC4_STRIDE} from '../bvhAccel.js';
import {graphSlot} from '../continuationLayout.js';
import {anisotropyAxes, geometryAxes, smoothNormal, surfaceTangent, surfaceUvs} from '../wgsl/chunks/surfaceAttributes.wgsl.js';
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

export function graphGeometryNeeds(g: GraphIR, frames: boolean): GraphGeometryNeeds {
    let uv = false, normal = false, frame = false;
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
    if (frame) { uv = true; normal = true; }
    return {uv, normal, frame};
}

const VERTEX_CONSTANT_KEYS: string[] = [
    ...WGPU_RUNTIME_VERTEX_CONSTANTS,
    'POSITION_OFF',
    'USE_UV1',
];

export function compactGraphPassDecls(graphs: readonly GraphGeometryNeeds[], vertex: CompactVertexConfig, frames: boolean): string {
    const uv = graphs.some(g => g.uv);
    if (!uv && !graphs.some(g => g.normal)) return '';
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
    const piDecl = uv ? 'const PI = 3.14159265358979323846;\n' : '';
    let code = /* wgsl */ `
${constDecls}
${piDecl}${rtUniformDecl}
${triBindings}
${attrBinding}
${vertexAttributeReaders(vertex.compactVertices, frames)}
${indexFn}
${uv ? uvProjectionWgsl : ''}
${graphs.some(g => g.frame) ? anisotropyAxes : ''}
`;
    if (runtime) code = runtimeVertexLayoutSource(code);
    return code;
}

export function compactGraphPassLoad(needs: GraphGeometryNeeds, vertex?: CompactVertexConfig): string {
    if (!needs.uv && !needs.normal && !needs.frame) {
        return /* wgsl */ `  let mx_uv = vec2f(0.0);
  let mx_uv1 = vec2f(0.0);
  let mx_n = vec3f(0.0, 0.0, 1.0);
  let mx_gt = vec3f(1.0, 0.0, 0.0);
  let mx_gb = vec3f(0.0, 1.0, 0.0);`;
    }
    return /* wgsl */ `  let indices = mx_tri_indices(instance, (*h).triangle);
  let i0 = indices.x; let i1 = indices.y; let i2 = indices.z;
  let bary = vec3f((*h).bx, (*h).by, (*h).bz);
  let mx_fallback = bitcast<i32>(instancesBuffer[instance * ${INSTANCE_VEC4_STRIDE}].z) >> 8;
  let material = materialsBuffer[mx_fallback];
  let uvProjection = i32(material.uvProjection);
  var normal = vec3f(0.0, 0.0, 1.0);
  if (${needs.normal ? 'true' : 'uvProjection > 0'}) {
    let n0 = vertexNormal(i0); let n1 = vertexNormal(i1); let n2 = vertexNormal(i2);
    normal = normalize(${smoothNormal});
  }
  let mx_n = ${needs.normal ? 'normalize(transpose(mat3x3<f32>(mx_w2l_m[0].xyz, mx_w2l_m[1].xyz, mx_w2l_m[2].xyz)) * normal)' : 'vec3f(0.0, 0.0, 1.0)'};
${needs.uv ? surfaceUvs('compact', vertex?.runtimeVertexLayout) + '  let mx_uv = uv; let mx_uv1 = secondaryUv;' : '  let mx_uv = vec2f(0.0); let mx_uv1 = vec2f(0.0);'}
${needs.frame ? /* wgsl */ `${surfaceTangent('compact', vertex?.runtimeVertexLayout)}
  let p2 = vertexPosition(i2);
  let dp1 = vertexPosition(i0) - p2;
  let dp2 = vertexPosition(i1) - p2;
  let mx_axes = ${geometryAxes};
  let mx_gt = normalize((mx_l2w_m * vec4f(mx_axes[0], 0.0)).xyz);
  let mx_gb = normalize((mx_l2w_m * vec4f(mx_axes[1], 0.0)).xyz);` : '  let mx_gt = vec3f(1.0, 0.0, 0.0); let mx_gb = vec3f(0.0, 1.0, 0.0);'}`;
}

export function compactIntersectRestoreWgsl(): string {
    return /* wgsl */ `  var isHit = false; var hitInsIdx = -1; var resolvedMat = -1;
  var hitPosition: vec3f; var hitNormal: vec3f; var hitBarycentric: vec3f;
  if (graphReady) {
    let h = &${graphSlot('graphLast-1u')};
    hitInsIdx = (*h).instance; let triIdx = (*h).triangle; let hitT = (*h).distance;
    hitBarycentric = vec3f((*h).bx, (*h).by, (*h).bz);
    hitPosition = (*h).position;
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
        (*si).hit = true; (*si).instanceIndex = hitInsIdx; (*si).materialIndex = resolvedMat;
        // The intersection computes all three weights independently. Rebuilding
        // z from x and y can change UVs and the resumed shading frame.
        (*si).barycentrics = hitBarycentric.xy; (*si).barycentricZ = hitBarycentric.z;
        // Save the original local point. Projecting after a round trip through
        // world space can move a texture lookup on transformed instances.
        (*si).position = hitPosition;
        return;
      }
    }
  }`;
}
