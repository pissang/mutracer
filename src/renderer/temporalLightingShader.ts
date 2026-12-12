export const reuseShift = 16;
export const reuseScale = 255;

export const lightingConfidenceWGSL = (reflections: boolean, adaptive = false) => /* wgsl */ `
fn lightingPatchMatches(at: vec2i, frame: u32, id: vec3u, revision: u32, center: vec4f) -> bool {
  if (any(at < vec2i(0)) || any(at >= vec2i(p.size))) { return false; }
  let flags = frameFlags(at,frame);
  if ((flags & (CENTER_HIT | HDR_MISSING)) != CENTER_HIT || ((flags >> 2u) & 255u) < 250u) { return false; }
  let key = textureLoad(ids,at,i32(frame),0);
  if (any(key.xyz != id) || key.w != revision) { return false; }
  let guide = textureLoad(surfaces,at,i32(frame*2u),0);
  return dot(guide.xyz,center.xyz) >= .97 && abs(guide.w-center.w) < .025*center.w;
}

fn lightingSignal(at: vec2i, frame: u32, reflectedSignal: bool) -> vec3f {
  ${reflections ? 'if (reflectedSignal) { return reflection(at,frame); }' : ''}
  return radiance(at,frame);
}

fn lightingConfidence(x: vec2i, y: vec2i, reflectedSignal: bool) -> f32 {
  if ((p.mode & 16u) == 0u) { return 1.; }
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
    let offset = vec2i(dx,dy);
    let a = x+offset;
    let b = y+offset;
    if (!lightingPatchMatches(a,p.current,id,revision,current) ||
        !lightingPatchMatches(b,p.source,id,revision,source)) { continue; }
    let ca = lightingSignal(a,p.current,reflectedSignal);
    let cb = lightingSignal(b,p.source,reflectedSignal);
    let difference = clamp((cb-ca)/max(.02,dot(ca+cb,luma)),vec3f(-1),vec3f(1));
    sum += difference;
    squares += difference*difference;
    count += 1.;
  }}
  if (count < 4.) { return 0.; }
  let mean = sum/count;
  let sigma = sqrt(max(vec3f(0),squares/count-mean*mean)/(count-1.));
  let evidence = abs(mean)-.75*sigma;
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
