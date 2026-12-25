import {INSTANCE_VEC4_STRIDE} from '../bvhAccel.js';

// The guide has already found the receiver. Compute its apparent position
// in a tangent plane without intersecting the scene again.
export function viewportProjection(nativeHardwareIndices = false) { return /* wgsl */ `
// A smooth sphere's interpolated normal can match its face normal at the
// center of every triangle. Its reflection still rotates across the face.
fn flatMirrorTriangle(si: ptr<function, SurfaceInteraction>) -> bool {
${nativeHardwareIndices ? '  let indices = mtIndices((*si).instanceIndex, (*si).triangleIndex);' : `  let offset = bitcast<i32>(instancesBuffer[(*si).instanceIndex * ${INSTANCE_VEC4_STRIDE}].y);
  let indices = bitcast<vec3i>(bvhBuffer[(*si).triangleIndex].xyz) + vec3i(offset);`}
  let n = vertexNormal(indices.x);
  return all(n == vertexNormal(indices.y)) && all(n == vertexNormal(indices.z));
}

fn refractedImage(point: vec3f, normal: vec3f, receiver: vec3f, eta: f32, thickness: f32,
    eye: vec3f, forward: vec3f, vp: mat4x4f) -> vec4f {
  // Outside a parallel slab both segments share the incident slope.
  let total = dot(point - receiver, normal);
  let depth = select(total, thickness, thickness > 0.0);
  if (depth <= 0.0 || total < depth) { return vec4f(0.0); }
  // From Snell's law tan(t) / tan(i) = eta / sqrt(1 + (1-eta²) tan²(i)).
  // Scaling the normal depth by this ratio gives the apparent receiver.
  var ratio: f32;
  if (all(vec3f(vp[0].w, vp[1].w, vp[2].w) == vec3f(0.0))) {
    let c = -dot(normal, forward);
    let cosT2 = 1.0 - eta * eta * (1.0 - c * c);
    if (c <= 0.0 || cosT2 <= 0.0) { return vec4f(0.0); }
    ratio = eta * c * inverseSqrt(cosT2);
  } else {
    let incident = dot(eye - point, normal);
    if (incident <= 0.0) { return vec4f(0.0); }
    let height = incident + (total - depth);
    let lateral = length((eye - receiver) - normal * (height + depth));
    // Solve height*tan(i) + depth*tan(t) = lateral. Start from the
    // optically thinner side so the Newton steps stay below the root.
    let reverse = eta > 1.0;
    let a = select(height, depth, reverse);
    let b = select(depth, height, reverse);
    let e = select(eta, 1.0 / eta, reverse);
    let k = 1.0 - e * e;
    var u = lateral / (a + b * e);
    for (var i = 0; i < 4; i++) {
      let inv = inverseSqrt(1.0 + k * u * u);
      u += (lateral - u * (a + b * e * inv)) / (a + b * e * inv * inv * inv);
    }
    let scale = e * inverseSqrt(1.0 + k * u * u);
    if (abs(u * (a + b * scale) - lateral) > 1e-4 * max(lateral, a + b)) { return vec4f(0.0); }
    ratio = select(scale, 1.0 / scale, reverse);
  }
  return vec4f(receiver + normal * (depth * (1.0 - ratio)), 1.0);
}
`; }
