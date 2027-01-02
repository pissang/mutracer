// Portions adapted from ray-tracing-renderer@0.10.15
// (https://github.com/hoverinc/ray-tracing-renderer).
// Copyright (c) 2019 HOVER, MIT license; see LICENSES/RayTracingRenderer-MIT.txt.
import {uvProjectionConstants} from '../../materialConstants.js';
import {runtimeVertexFlag} from '../../wgpuVertexLayout.js';

// The intersection and the deferred evaluator must interpolate in the same
// order. Both use the original triangle weights and project in local space.
export const anisotropyAxes = /* wgsl */ `
fn anisotropy_axes(normal: vec3f, dp1: vec3f, dp2: vec3f, duv1: vec2f, duv2: vec2f, input: vec4f) -> mat2x3f {
  let determinant = duv1.x * duv2.y - duv1.y * duv2.x;
  var t = input.xyz;
  var b = vec3f(0.0);
  // Internal W=2 marks an authored XYZ tangent whose sign is derived from UVs.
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

export const smoothNormal = /* wgsl */ `bary.x * n0 + bary.y * n1 + bary.z * n2`;

export function surfaceUvs(target: 'trace' | 'compact', runtimeVertexLayout = false, uvScale = 'material.uvScale') {
  const enabled = runtimeVertexLayout ? runtimeVertexFlag('HAS_VERTEX_UV') : 'USE_UV';
  const position = target === 'compact' ? '(*h).position' : '(*si).position';
  const projectionNormal = target === 'compact' ? 'normal' : 'select(normal, normalForSphericalProj, isSphericalProj)';
  return /* wgsl */ `
  var uv: vec2f;
  var uv0: vec2f;
  var uv1: vec2f;
  var uv2: vec2f;
  var secondaryUv = vec2f(0.0);
  if (${enabled}) {
    uv0 = vertexUv(i0);
    uv1 = vertexUv(i1);
    uv2 = vertexUv(i2);
    uv = bary.x * uv0 + bary.y * uv1 + bary.z * uv2;
    if (USE_UV1) {
      let secondaryUv0 = vertexUv1(i0);
      let secondaryUv1 = vertexUv1(i1);
      let secondaryUv2 = vertexUv1(i2);
      secondaryUv = bary.x * secondaryUv0
        + bary.y * secondaryUv1
        + bary.z * secondaryUv2;
    }
  }

  if (uvProjection > 0) {
    uv = projectUV(uvProjection, ${position}, ${projectionNormal});
    secondaryUv = uv;
  }

  uv = uv * ${uvScale};
  secondaryUv = secondaryUv * ${uvScale};

  // Force repeating UVs for triplanar mapping
  if (uvProjection == ${uvProjectionConstants.triplanar}) {
    uv = fract(uv);
  }
`;
}

export function surfaceTangent(target: 'trace' | 'compact', runtimeVertexLayout = false) {
  const enabled = runtimeVertexLayout ? runtimeVertexFlag('HAS_VERTEX_TANGENT') : 'USE_TANGENT';
  return /* wgsl */ `
  var inputTangent = vec4f(0.0);
  if (${enabled}) {
    inputTangent = bary.x * vertexTangent(i0)
      + bary.y * vertexTangent(i1)
      + bary.z * vertexTangent(i2);${target === 'trace' ? /* wgsl */ `
    // Zero selects the BSDF's fallback basis, including on meshes without tangents.
    (*si).tangent = vec3f(0.0);
    if (dot(inputTangent.xyz, inputTangent.xyz) > 0.0) {
      (*si).tangent = normalize(inputTangent.xyz);
    }` : ''}
  }
`;
}

export const geometryAxes = /* wgsl */ `anisotropy_axes(normal, dp1, dp2, uv0-uv2, uv1-uv2, inputTangent)`;
