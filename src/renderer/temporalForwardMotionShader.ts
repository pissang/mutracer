export const cameraCutFlag = 1 << 7;
export const oidnMotionFlag = 1 << 9;

export const forwardMotionWGSL = /* wgsl */ `
// Reusing sheared raw samples can turn isolated noise into coherent
// patches before OIDN. Taper each step in units of image height, so a
// long path cannot hide a fast pan by averaging it with stationary steps.
fn oidnStepWeight(fromPixel: vec2f, toPixel: vec2f) -> f32 {
  if ((p.mode & ${oidnMotionFlag}u) == 0u) { return 1.; }
  return 1. - smoothstep(.08, .16, length(toPixel - fromPixel) / f32(p.size.y));
}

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
fn traceMotionFrom(x:vec2f,id:vec3u,first:u32,delta:i32)->vec4f{
  let revision=revisionAt(vec2i(x),first);
  var confidence = 1.;
  var q=x;var depth=guideAt(x,first,0u,id,revision).w;var normal=guideAt(x,first,1u,id,revision).xyz;
  let capacity=i32(arrayLength(&cameras));
  for(var step=0;step<abs(delta);step++){
    let laterI=i32(first)+select(-step,step+1,delta>0);let later=u32((laterI%capacity+capacity)%capacity);
    let prior=(later+u32(capacity)-1u)%u32(capacity);let src=select(prior,later,delta<0);let dst=select(later,prior,delta<0);
    let sourceNormal=guideAt(q,src,1u,id,revision);
    if(sourceNormal.w<=0.||dot(normal,sourceNormal.xyz)<.95){return vec4f(q,depth,0);}
    let motion = motionAt(q, later, id, revision);
    var next: vec2f;
    if (delta < 0) {
      if (motion.w != 3.0) { return vec4f(q, depth, 0); }
      next = q + motion.xy;
      depth = motion.z;
    } else {
      var forward = invertForwardMotion(q, later, id, revision, motion);
      if (forward.w == 0.0 && p.symmetric == 1u) {
        let seed = predictForwardSeed(q, later, prior, id, revision);
        forward = invertForwardMotion(q, later, id, revision, seed);
        if (forward.w == 0.0 && motionAt(q, prior, id, revision).w != 3.) {
          forward = invertForwardMotion(q, later, id, revision, cameraSeed(q, depth, prior, later));
        }
      }
      if (forward.w == 0.0) { return vec4f(q, depth, 0); }
      next = forward.xy;
      let currentDepth = guideAt(next, later, 0u, id, revision);
      if (currentDepth.w <= 0.0) { return vec4f(q, depth, 0); }
      depth += currentDepth.w - forward.z;
    }
    if(!inFrame(next)){return vec4f(q,depth,0);}let destNormal=guideAt(next,dst,1u,id,revision);
    if(destNormal.w<=0.||dot(normal,destNormal.xyz)<.95){return vec4f(q,depth,0);}
    confidence *= oidnStepWeight(q, next);
    if (confidence == 0.) { return vec4f(q, depth, 0); }
    q=next;normal=destNormal.xyz;
  }
  return vec4f(q,depth,confidence);
}
fn traceMotion(x:vec2f,id:vec3u)->vec4f{return traceMotionFrom(x,id,p.current,p.delta);}
`;
