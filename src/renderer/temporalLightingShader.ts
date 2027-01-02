import {SPECULAR_GUIDE_ROUGHNESS_RANGE} from './denoisingGuidePolicy.js';

export const reuseShift = 16;
export const reuseScale = 255;

export const lightingConfidenceWGSL = (reflections: boolean, adaptive: boolean | 'local' = false, transmission = false) => {
  const local = transmission && adaptive === 'local';
  const compact = local ? 'glass || shadow' : 'glass';
  return /* wgsl */ `
fn lightingPatchMatches(at: vec2i, frame: u32, id: vec3u, revision: u32, center: vec4f) -> bool {
  if (any(at < vec2i(0)) || any(at >= vec2i(p.size))) { return false; }
  let flags = frameFlags(at,frame);
  if ((flags & (CENTER_HIT | HDR_MISSING)) != CENTER_HIT || ((flags >> 2u) & 255u) < 250u) { return false; }
  let key = idKey(at,frame);
  if (any(key.xyz != id) || key.w != revision) { return false; }
  let guide = textureLoad(surfaces,at,i32(frame),0);
  return dot(guide.xyz,center.xyz) >= .97 && abs(guide.w-center.w) < .025*center.w;
}

fn lightingSignal(at: vec2i, frame: u32, reflectedSignal: bool) -> vec3f {
  ${reflections ? 'if (reflectedSignal) { return reflection(at,frame); }' : ''}
  return radiance(at,frame);
}

fn lightingConfidence(x: vec2i, y: vec2i, reflectedSignal: bool) -> f32 {
  ${transmission ? /* wgsl */ `let lightingChanged = (p.mode & 16u) != 0u;
  let glass = !reflectedSignal && !lightingChanged &&
    (frameFlags(x,p.current) & CLEAR_TRANSMISSION) != 0u;
  ${local ? `let shadow = !glass && !lightingChanged;
  if (shadow && (reflectedSignal || any(x != y) || abs(p.delta) < 2)) { return 1.; }` :
    'if (!glass && !lightingChanged) { return 1.; }'}
  if (glass && surfaceMaterial(x).x >= ${SPECULAR_GUIDE_ROUGHNESS_RANGE[1]}) { return 1.; }` : 'if ((p.mode & 16u) == 0u) { return 1.; }'}
  let id = ident(x,p.current);
  let revision = revisionAt(x,p.current);
  let current = vec4f(surface(x,p.current,1u).xyz,surface(x,p.current,0u).w);
  let source = vec4f(surface(y,p.source,1u).xyz,surface(y,p.source,0u).w);
  let luma = vec3f(.2126,.7152,.0722);
  var sum = vec3f(0);
  var squares = vec3f(0);
  var count = 0.;
  // Paired differences cancel static texture structure. Normalize each pair
  // by its joint luminance to bound outliers without discarding chromatic changes.
  for (var dy = -4; dy <= 4; dy += 2) { for (var dx = -4; dx <= 4; dx += 2) {
    ${transmission ? /* wgsl */ `// The history samples being weighted must not vote for themselves.
    if ((${compact}) && dx == 0 && dy == 0) { continue; }
    let offset = select(vec2i(dx,dy),vec2i(dx,dy)/2,${compact});` : 'let offset = vec2i(dx,dy);'}
    let a = x+offset;
    let b = y+offset;
    if (!lightingPatchMatches(a,p.current,id,revision,current) ||
        !lightingPatchMatches(b,p.source,id,revision,source)) { continue; }
    let ca = lightingSignal(a,p.current,reflectedSignal);
    let cb = lightingSignal(b,p.source,reflectedSignal);
    let delta = (cb-ca)/max(.02,dot(ca+cb,luma));
    ${local ? 'let difference = select(clamp(delta,vec3f(-1),vec3f(1)),vec3f(clamp(dot(delta,luma),-.25,.25)),shadow);' :
      'let difference = clamp(delta,vec3f(-1),vec3f(1));'}
    sum += difference;
    squares += difference*difference;
    count += 1.;
  }}
${local ? '  if (shadow && count < 12.) { return 1.; }' : ''}
  if (count < 4.) { return 0.; }
  let mean = sum/count;
  let sigma = sqrt(max(vec3f(0),squares/count-mean*mean)/(count-1.));
${local ? `  // Moving occluders need no light edit. Require a coherent shift
  // among the neighbors, excluding the sample whose weight we control.
  if (shadow) { return 1.-smoothstep(.005,.030,abs(mean.x)-1.5*sigma.x); }
` : ''}${transmission ? transmissionConfidence : ''}  let evidence = abs(mean)-.75*sigma;
  ${adaptive ? 'let strict=' : 'return '}1.-smoothstep(.015,.055,max(evidence.x,max(evidence.y,evidence.z)));
${adaptive ? /* wgsl */ `  let reuse=f32(p.mode >> ${reuseShift}u)/${reuseScale}.;
  if (reuse<=0. || count<8. || reflectedSignal) { return strict; }
  // With a smooth light track and enough same-surface taps, demand stronger
  // local evidence before treating Monte Carlo variation as a lighting edit.
  let reliable=abs(mean)-2.*sigma;
  let relaxed=1.-smoothstep(.035,.11,max(reliable.x,max(reliable.y,reliable.z)));
  return mix(strict,relaxed,reuse);
` : ''}}
`;
};

// Surface motion tracks the entry point, which can see a different part of
// the scene through a moving dielectric. The larger of the ray and normal
// changes limits trust in a noisy patch match. Keep the independent
// reflected-image estimate and broaden the tolerance for rough transmission.
const transmissionConfidence = /* wgsl */ `  if (glass) {
    let roughness = surfaceMaterial(x).x;
    let sharp = 1. - smoothstep(${SPECULAR_GUIDE_ROUGHNESS_RANGE[0]}, ${SPECULAR_GUIDE_ROUGHNESS_RANGE[1]}, roughness);
    let incident = length(viewRay(vec2f(x),p.current) - viewRay(vec2f(y),p.source));
    let turn = length(current.xyz-source.xyz);
    let change = cameras[p.current].lens.x * max(incident,turn);
    let footprint = max(1.,cameras[p.current].lens.x * roughness * roughness);
    let slip = max(0., change/footprint - 1.);
    let evidence = abs(mean) - 1.5*sigma;
    let mismatch = smoothstep(.035,.14,max(evidence.r,max(evidence.g,evidence.b)));
    return mix(1.,(1.-mismatch) * inverseSqrt(1. + .1*slip),sharp);
  }
`;
