export const forwardMotionWGSL = /* wgsl */ `
// Immediately after disocclusion there is no backward motion to extrapolate.
// Use the camera-only projection as an inverse solver seed, never as a tap.
// The clip x, y and w rows recover a perspective point at known view depth,
// including off-axis frusta. Orthographic matrices have no perspective row.
fn cameraSeed(q: vec2f, depth: f32, prior: u32, later: u32) -> vec4f {
  let vp = cameras[prior].vp;
  let a = vec3f(vp[0].x, vp[1].x, vp[2].x);
  let b = vec3f(vp[0].y, vp[1].y, vp[2].y);
  let c = vec3f(vp[0].w, vp[1].w, vp[2].w);
  let det = dot(a, cross(b, c));
  if (abs(det) < 1e-8 || depth <= 0.) { return vec4f(0.); }
  let scale = vec2f(p.size) * vec2f(.5, -.5);
  let center = .5 * vec2f(p.size) - .5;
  let rhs = vec3f((q - center) / scale, 1.) * depth - vp[3].xyw;
  let point = (rhs.x * cross(b, c) + rhs.y * cross(c, a) + rhs.z * cross(a, b)) / det;
  let clip = cameras[later].vp * vec4f(point, 1.);
  if (clip.w <= 0.) { return vec4f(0.); }
  let guess = center + scale * clip.xy / clip.w;
  // A missing backward vector can also mean the point just entered the
  // viewport. Keep the local search result near that moving boundary.
  if (!inFrame(q + (q - guess))) { return vec4f(0.); }
  return vec4f(q - guess, 0., 3.);
}

// The source point can be outside the later frame's same-ID footprint
// even when the inverse has a visible solution. A seed is just a proposal;
// invertForwardMotion still samples and validates the later motion field.
fn predictForwardSeed(q: vec2f, later: u32, prior: u32, id: vec3u, revision:u32) -> vec4f {
  let previous = motionAt(q, prior, id, revision);
  let guess = q - select(vec2f(0.0), previous.xy, previous.w == 3.0);
  let prediction = motionAt(guess, later, id, revision);
  if (prediction.w == 3.0 && motionAt(q - prediction.xy, later, id, revision).w == 3.0) {
    return prediction;
  }
  let center = vec2i(floor(clamp(guess, vec2f(0), vec2f(p.size) - 1.0) + 0.5));
  let radius = select(4, 2, previous.w == 3.0);
  var best = 4.0;
  var seed = vec4f(0.0);
  for (var y = -radius; y <= radius; y++) {
    for (var x = -radius; x <= radius; x++) {
      let at = center + vec2i(x, y);
      if (any(at < vec2i(0)) || any(at >= vec2i(p.size)) || !sameMaterial(at, later, id, revision)) {
        continue;
      }
      let motion = motionSample(at, later);
      if (motion.w != 3.0) { continue; }
      let residual = vec2f(at) + motion.xy - q;
      let error = dot(residual, residual);
      if (error < best) {
        best = error;
        seed = motion;
      }
    }
  }
  return seed;
}
fn invertForwardMotion(q: vec2f, later: u32, id: vec3u, revision:u32, seed: vec4f) -> vec4f {
  if (seed.w != 3.0) { return vec4f(0.0); }
  var next = q - seed.xy;
  for (var iteration = 0; iteration < 4; iteration++) {
    let edge = motionAt(next, later, id, revision);
    if (edge.w != 3.0) { return vec4f(0.0); }
    next = q - edge.xy;
  }
  let edge = motionAt(next, later, id, revision);
  if (edge.w != 3.0 || length(next + edge.xy - q) >= 0.05) { return vec4f(0.0); }
  return vec4f(next, edge.z, 1.0);
}
`;
