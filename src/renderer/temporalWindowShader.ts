import {reflectionWindowWGSL} from './temporalReflectionShader.js';
import {temporalMaterialWGSL, temporalMetadataWGSL, temporalOverflowWGSL, temporalRadianceWGSL} from './temporalKernels.js';

export const temporalRecoveryRadius = 3;

export const directGeometryWGSL = /* wgsl */ `
fn surface(x: vec2i, frame: u32, field: u32) -> vec4f {
  let data = textureLoad(surfaces, x, i32(frame*2u), 0);
  let flags = frameFlags(x, frame);
  let hit = (flags & CENTER_HIT) != 0u;
  if (field == 0u) { return vec4f(0, 0, 0, select(0., data.w, hit)); }
  return vec4f(data.xyz, f32(hit));
}
fn ident(x: vec2i, frame: u32) -> vec3u {
  return textureLoad(ids, x, i32(frame), 0).xyz;
}
@group(0) @binding(9) var motions: texture_2d_array<f32>;
${temporalMetadataWGSL}
fn inFrame(q:vec2f)->bool{return all(q>=vec2f(0))&&all(q<=vec2f(p.size)-1.0);}
fn revisionAt(x:vec2i,frame:u32)->u32{return select(0u,textureLoad(ids,x,i32(frame),0).w,(p.mode&4u)!=0u);}
fn sameMaterial(x:vec2i,frame:u32,id:vec3u,revision:u32)->bool{return all(ident(x,frame)==id)&&revisionAt(x,frame)==revision;}
fn motionAt(q:vec2f,frame:u32,id:vec3u,revision:u32)->vec4f{
  if(!inFrame(q)){return vec4f(0);}let origin=vec2i(floor(q));let phase=fract(q);var value=vec4f(0);var total=0.;
  for(var dy=0;dy<2;dy++){for(var dx=0;dx<2;dx++){
    let at=origin+vec2i(dx,dy);if(any(at>=vec2i(p.size))||!sameMaterial(at,frame,id,revision)){continue;}
    let m=motionSample(at, frame);if(m.w!=3.){continue;}
    let w=select(1.-phase.x,phase.x,dx==1)*select(1.-phase.y,phase.y,dy==1);value+=m*w;total+=w;
  }}
  if(total<=0.){return vec4f(0);}return vec4f(value.xyz/total,3.);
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
fn guideAt(q:vec2f,frame:u32,field:u32,id:vec3u,revision:u32)->vec4f{
  if(!inFrame(q)){return vec4f(0);}let origin=vec2i(floor(q));let phase=fract(q);var value=vec4f(0);var total=0.;
  for(var dy=0;dy<2;dy++){for(var dx=0;dx<2;dx++){
    let at=origin+vec2i(dx,dy);if(any(at>=vec2i(p.size))||!sameMaterial(at,frame,id,revision)){continue;}
    let s=surface(at,frame,field);if(s.w<=0.){continue;}
    let w=select(1.-phase.x,phase.x,dx==1)*select(1.-phase.y,phase.y,dy==1);value+=s*w;total+=w;
  }}if(total<=0.){return vec4f(0);}value/=total;
  if(field==1u){value=vec4f(normalize(value.xyz),1.);}return value;
}
fn traceMotionFrom(x:vec2f,id:vec3u,first:u32,delta:i32)->vec4f{
  let revision=revisionAt(vec2i(x),first);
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
      }
      if (forward.w == 0.0) { return vec4f(q, depth, 0); }
      next = forward.xy;
      let currentDepth = guideAt(next, later, 0u, id, revision);
      if (currentDepth.w <= 0.0) { return vec4f(q, depth, 0); }
      depth += currentDepth.w - forward.z;
    }
    if(!inFrame(next)){return vec4f(q,depth,0);}let destNormal=guideAt(next,dst,1u,id,revision);
    if(destNormal.w<=0.||dot(normal,destNormal.xyz)<.95){return vec4f(q,depth,0);}
    q=next;normal=destNormal.xyz;
  }
  return vec4f(q,depth,1.);
}
fn traceMotion(x:vec2f,id:vec3u)->vec4f{return traceMotionFrom(x,id,p.current,p.delta);}
fn coc(depth:f32, frame:u32)->f32 {
  let lens=cameras[frame].lens;
  return lens.x*lens.y*abs(1.0/max(depth,1e-4)-1.0/lens.z);
}
`;

// Direct temporal window. Each neighbor is projected once into the current frame.
const createWindowBindingsAndGeometry = (interactive = false, jittered = false) => /* wgsl */ `
struct Params { size: vec2u, current: u32, source: u32, delta: i32, symmetric: u32, stage: u32, mode: u32, radiusMin: u32, radiusMax: u32${interactive ? ', guideBank: u32' : ''}${jittered ? ', jitterMotion: vec2f' : ''} }
struct Camera { vp: mat4x4f, lens: vec4f }
${temporalOverflowWGSL}
@group(0) @binding(0) var<uniform> p: Params;
@group(0) @binding(1) var surfaces: texture_2d_array<f32>;
@group(0) @binding(2) var ids: texture_2d_array<u32>;
@group(0) @binding(3) var hdr: texture_2d_array<f32>;
@group(0) @binding(4) var<storage, read> cameras: array<Camera>;
@group(0) @binding(5) var<storage, read_write> total: array<vec4f>;
@group(0) @binding(6) var<storage, read_write> output: array<vec4f>;
@group(0) @binding(7) var<storage, read_write> overflow: array<Overflow>;
@group(0) @binding(8) var<storage, read_write> rejects: array<atomic<u32>>;
@group(0) @binding(10) var materials: texture_2d_array<u32>;

${temporalMaterialWGSL}
fn surfaceMaterial(at: vec2i) -> vec3f {
  return unpackSurfaceMaterial(textureLoad(materials, at, i32(p.current), 0).x);
}
fn surfaceRadius(radius: f32, material: vec3f) -> f32 {
  if (material.y <= METALLIC_THRESHOLD || material.x >= .24) { return radius; }
${interactive ? `  // A short surface-aligned history reduces single-sample noise while
  // limiting how far a moving reflection can trail its current position.
  let shortHistory = min(radius, 2.);
  return max(shortHistory, (radius + 1.) * smoothstep(.05, .24, material.x) - 1.);` :
    '  return (radius + 1.) * smoothstep(.05, .24, material.x) - 1.;'}
}

${directGeometryWGSL}
${temporalRadianceWGSL}
fn radiance(x:vec2i,frame:u32)->vec3f { return loadRadiance(x, frame, p.size.x).rgb; }
fn overflowMissing(x:vec2i,frame:u32)->bool {
  return (frameFlags(x, frame) & HDR_MISSING) != 0u;
}
fn landingNormal(q: vec2f, id: vec3u, revision:u32) -> vec3f {
  // Follow the same surface as the trace when the nearest texel belongs to
  // a different surface. Causal reconstruction retains its existing sampler.
  if (p.symmetric == 1u) { return guideAt(q, p.source, 1u, id, revision).xyz; }
  let nearest = clamp(vec2i(floor(q + 0.5)), vec2i(0), vec2i(p.size) - 1);
  return surface(nearest, p.source, 1u).xyz;
}
fn viewRay(q: vec2f, frame: u32) -> vec3f {
  let vp = cameras[frame].vp;
  let right = vec3f(vp[0].x,vp[1].x,vp[2].x);
  let up = vec3f(vp[0].y,vp[1].y,vp[2].y);
  let perspective = vec3f(vp[0].w,vp[1].w,vp[2].w);
  let wSquared = dot(perspective,perspective);
  if (wSquared < 1e-12) { return normalize(cross(up,right)); }
  // Reconstruct a direction with clip-space w = 1 before normalizing it.
  let forward = perspective/wSquared;
  let offset = vec2f(dot(right,forward),dot(up,forward));
  let xAxis = right-offset.x*perspective;
  let yAxis = up-offset.y*perspective;
  let ndc = (2.*(q+.5)/vec2f(p.size)-1.)*vec2f(1.,-1.)-offset;
  return normalize(forward+ndc.x*xAxis/dot(xAxis,xAxis)+ndc.y*yAxis/dot(yAxis,yAxis));
}
// A matched surface point can see different incident light through a narrow
// reflection lobe. Compare its reflected rays in world space, so a pure camera
// pan around the same origin can keep samples from stationary reflectors.
fn hasGlossyDielectric(material: vec3f) -> bool {
  return material.z > .005 && material.x < .15;
}
fn dielectricSurfaceConfidence(x: vec2i, q: vec2f, material: vec3f) -> f32 {
  if (!hasGlossyDielectric(material)) { return 1.; }
  let n = normalize(surface(x,p.current,1u).xyz);
  let oldNormal = landingNormal(q,ident(x,p.current),revisionAt(x,p.current));
  let current = reflect(viewRay(vec2f(x),p.current),n);
  let neighbor = reflect(viewRay(q,p.source),oldNormal);
  let focal = cameras[p.current].lens.x;
  let slip = focal*length(current-neighbor);
  let tolerance = max(.15,.12*focal*material.x*material.x);
  let glossy = smoothstep(.005,.035,material.z)*(1.-smoothstep(.075,.15,material.x));
  return 1.-glossy*smoothstep(.035,tolerance,slip);
}
fn tapRejection(at:vec2i, targetDepth:f32, targetNormal:vec3f, id:vec3u, revision:u32)->u32 {
  let oldPos=surface(at,p.source,0u);
  let oldNormal=surface(at,p.source,1u);
  if (!(oldPos.w>0.0001 && oldNormal.w>0.0)) { return 5u; }
  if (!sameMaterial(at,p.source,id,revision)) { return 7u; }
  if (abs(oldPos.w-targetDepth)>0.015*targetDepth) { return 8u; }
  if (dot(oldNormal.xyz,targetNormal)<0.95) { return 9u; }
  return 0u;
}
fn rejection(x:vec2i, q:vec3f, nearest:vec2i, partial:bool)->u32 {
  let pos=surface(x,p.current,0u);
  if (!(pos.w>0.0001)) { return 1u; }
  if (!(all(q.xy>=vec2f(0)) && all(q.xy<=vec2f(p.size)-1.0) && q.z>0.0)) { return 3u; }
  // Focus changes can invalidate a radiance tap without breaking camera correspondence.
  if ((p.mode & 128u) == 0u && !(abs(coc(pos.w,p.current)-coc(q.z,p.source))<=0.5)) { return 4u; }
  let id=ident(x,p.current);
  let revision=revisionAt(x,p.current);
  let endpointNormal=landingNormal(q.xy,id,revision);
  if (partial) { return tapRejection(nearest,q.z,endpointNormal,id,revision); }
  let origin=vec2i(floor(q.xy));
  for (var dy=0;dy<=1;dy++) { for (var dx=0;dx<=1;dx++) {
    let at=min(origin+vec2i(dx,dy),vec2i(p.size)-1);
    let reason=tapRejection(at,q.z,endpointNormal,id,revision);
    if (reason!=0u) { return reason; }
  }}
  return 0u;
}
fn footprintWeight(x:vec2i,q:vec2f,nearest:vec2i,targetDepth:f32)->f32 {
  let origin=vec2i(floor(q));
  let phase=fract(q);
  let pos=surface(x,p.current,0u);
  let normal=surface(x,p.current,1u);
  let id=ident(x,p.current);
  let revision=revisionAt(x,p.current);
  let endpointNormal=landingNormal(q,id,revision);
  var coverage=0.0;
  for(var dy=0;dy<2;dy++){for(var dx=0;dx<2;dx++){
    let at=min(origin+vec2i(dx,dy),vec2i(p.size)-1);
    if(tapRejection(at,targetDepth,endpointNormal,id,revision)==0u){
      coverage+=select(1-phase.x,phase.x,dx==1)*select(1-phase.y,phase.y,dy==1);
    }
  }}
  // At a silhouette, even a validated nearest tap can have different subpixel coverage.
  let offset=q-vec2f(nearest);
  return select(0.35*coverage*exp(-16.*dot(offset,offset)),1.,coverage>.9999);
}
`;

const lightingConfidenceWGSL = (reflections: boolean) => /* wgsl */ `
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
  return 1.-smoothstep(.015,.055,max(evidence.x,max(evidence.y,evidence.z)));
}
`;

const recoverHistoryWGSL = (trackRecovery: boolean) => /* wgsl */ `
// Jittered hit coverage and square-root albedo share the motion flag lane.
// The center-ray identity remains the only authority for accepting a surface.
fn packedGuide(x: vec2i, frame: u32) -> u32 {
  return (frameFlags(x, frame) >> 2u) & GUIDE_MASK;
}
fn hitCoverage(x: vec2i, frame: u32) -> f32 {
  return f32(packedGuide(x,frame)&255u)/255.;
}
fn skyCorrection(x: vec2i, tap: vec2i, pos: vec4f, rgb: vec3f) -> vec3f {
  let current=packedGuide(x,p.current);
  let source=packedGuide(tap,p.source);
  if(min(current&255u,source&255u)>246u){return rgb;}
  let currentAlbedo=f32(current>>8u);
  let sourceAlbedo=f32(source>>8u);
  if(min(currentAlbedo,sourceAlbedo)<8. || abs(currentAlbedo-sourceAlbedo)<1.){return rgb;}

  // Estimate the sky contribution only when nearby misses agree that there
  // is no second visible surface behind this silhouette.
  let reach=i32(clamp(ceil(coc(pos.w,p.current))+1.,2.,4.));
  let id=ident(x,p.current);
  var background=vec3f(0);
  var count=0.;
  for(var dy=-1;dy<=1;dy++){
    for(var dx=-1;dx<=1;dx++){
      if(dx==0 && dy==0){continue;}
      let at=clamp(x+vec2i(dx,dy)*reach,vec2i(0),vec2i(p.size)-1);
      let depth=surface(at,p.current,0u).w;
      if(depth>0. && any(ident(at,p.current)!=id)){return rgb;}
      if(depth==0. && (packedGuide(at,p.current)&255u)<=8u){
        background+=radiance(at,p.current);
        count+=1.;
      }
    }
  }
  if(count<2.){return rgb;}
  background/=count;
  let ratio=clamp((currentAlbedo*currentAlbedo)/(sourceAlbedo*sourceAlbedo),.5,1.8);
  let prediction=max(vec3f(0),background+(rgb-background)*ratio);
  return mix(rgb,prediction,.75);
}

struct HistoryTap { at: vec2i, support: f32${trackRecovery ? ', recovered: bool' : ''} }
fn recoverTap(x: vec2i, pos: vec4f, q: vec3f, original: HistoryTap) -> HistoryTap {
  let nearestDepth=surface(original.at,p.source,0u).w;
  if(nearestDepth>.0001 && nearestDepth<q.z*.985){return original;}
  let normal=surface(x,p.current,1u);
  let id=ident(x,p.current);
  let revision=revisionAt(x,p.current);
  let coverage=hitCoverage(x,p.current);
  var best=0.;
  var at=original.at;
  for(var dy=-1;dy<=1;dy++){
    for(var dx=-1;dx<=1;dx++){
      let tap=original.at+vec2i(dx,dy);
      if(any(tap<vec2i(0)) || any(tap>=vec2i(p.size))){continue;}
      let endpointNormal=landingNormal(q.xy,id,revision);
      let why=tapRejection(tap,q.z,endpointNormal,id,revision);
      if(why!=0u && why!=9u){continue;}
      let source=surface(tap,p.source,0u);
      let alignment=dot(endpointNormal,surface(tap,p.source,1u).xyz);
      if(alignment<.80 || abs(source.w-q.z)>.015*q.z){continue;}
      let forward=vec2f(tap)-q.xy;
      let reversePath=traceMotionFrom(vec2f(tap),id,p.source,-p.delta);
      if(reversePath.w<=.5){continue;}
      let reverse=reversePath.xy-vec2f(x);
      let distance2=max(dot(forward,forward),dot(reverse,reverse));
      if(distance2>2.25){continue;}
      let coverageDelta=coverage-hitCoverage(tap,p.source);
      let score=exp(-1.5*distance2-(1.-min(alignment,1.))*24.-coverageDelta*coverageDelta*18.);
      if(score>best){
        best=score;
        at=tap;
      }
    }
  }
  let confidence=best*1.2*(4.-f32(abs(p.delta)))/3.;
  let mixed=1.-smoothstep(.85,1.,min(coverage,hitCoverage(at,p.source)));
  let luma=vec3f(.2126,.7152,.0722);
  let currentY=max(.005,dot(radiance(x,p.current),luma));
  let historyY=max(.005,dot(radiance(at,p.source),luma));
  let change=log(historyY/currentY);
  let support=confidence*exp(-mixed*(1.6*pow(max(change,0.),2.)+.2*pow(min(change,0.),2.)));
  if(support>original.support){return HistoryTap(at,support${trackRecovery ? ',true' : ''});}
  return original;
}
`;

// A center ray can miss a foreground silhouette even when jittered beauty
// samples hit it. The background's motion cannot carry that bright contribution.
const silhouetteConfidenceWGSL = /* wgsl */ `
fn silhouetteConfidence(x: vec2i, at: vec2i, pos: vec4f, rgb: vec3f) -> f32 {
  if (p.symmetric == 0u || (p.mode & 4u) == 0u ||
      (frameFlags(at,p.source) & NEARER_FOREGROUND) == 0u) { return 1.; }
  let luma = vec3f(.2126,.7152,.0722);
  let history = dot(rgb,luma);
  let current = max(.005,dot(radiance(x,p.current),luma));
  if (history <= 4.*current) { return 1.; }
  let id = ident(x,p.current);
  let revision = revisionAt(x,p.current);
  var peak = 0.;
  var supportedPeak = 0.;
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let neighbor = x+vec2i(dx,dy);
      if (!inFrame(vec2f(neighbor)) || !sameMaterial(neighbor,p.current,id,revision) ||
          abs(surface(neighbor,p.current,0u).w-pos.w) > .04*pos.w ||
          overflowMissing(neighbor,p.current)) { continue; }
      let value = dot(radiance(neighbor,p.current),luma);
      supportedPeak = max(supportedPeak,min(peak,value));
      peak = max(peak,value);
    }
  }
  let allowed = 4.*max(current,supportedPeak);
  if (history <= allowed) { return 1.; }
  let sourceDepth = surface(at,p.source,0u).w;
  let backgroundBlur = max(coc(pos.w,p.current),coc(sourceDepth,p.source));
  if (backgroundBlur >= 1.) { return 1.; }
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let neighbor = at+vec2i(dx,dy);
      if (!inFrame(vec2f(neighbor))) { continue; }
      let depth = surface(neighbor,p.source,0u).w;
      if (depth > 0. && depth < .96*sourceDepth &&
          dot(radiance(neighbor,p.source),luma) >= .9*history) {
        let edgeBlur = max(backgroundBlur,coc(depth,p.source));
        let confidence = 1.-smoothstep(.5,1.,edgeBlur);
        if (confidence > 0.) {
          return 1.-confidence*smoothstep(allowed,2.*allowed,history);
        }
      }
    }
  }
  return 1.;
}
`;

// The first 16 words keep the existing aggregate counters. Each diagnostic
// pixel records signed-offset eligibility and acceptance, packed reason
// counts, and the two resolved weight sums. Passes for a pixel run in order.
const windowDiagnosticsWGSL = /* wgsl */ `
fn diagnosticBase(index: u32) -> u32 { return 16u + 12u*index; }
fn diagnosticTap(index: u32, kind: u32) {
  let side = u32(p.delta > 0);
  let bit = 1u << u32(abs(p.delta)-1);
  atomicOr(&rejects[diagnosticBase(index)+side+2u*kind],bit);
}
fn diagnosticReason(index: u32, reason: u32, limited: bool) {
  if (limited) {
    atomicAdd(&rejects[diagnosticBase(index)+6u+reason/4u],1u << (8u*(reason%4u)));
  }
}
fn observeConfidence(index: u32, reason: u32, confidence: f32) -> f32 {
  diagnosticReason(index,reason,confidence<.95);
  return confidence;
}
`;

const startWindowWGSL = (guides = false, reflections = false, sampleTileSize?: number,
  diagnostics = false) => /* wgsl */ `
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g:vec3u) {
  if(any(g.xy>=p.size)){return;}
  let x=vec2i(g.xy); let index=g.y*p.size.x+g.x;
  if(p.stage==0u){
    total[index]=vec4f(radiance(x,p.current),1.0);${reflections ? `
    let reflected = reflection(x,p.current);
    total[index] = vec4f(total[index].rgb-reflected,1.0);
    reflectedTotal[index] = vec4f(reflected,1.0);${sampleTileSize ? '\n    reflectedTotal[index] *= centerSampleWeight(x);' : ''}
    if ((p.mode&32u)!=0u) { reflectedTotal[index+p.size.x*p.size.y]=vec4f(0); reflectedTotal[index+2u*p.size.x*p.size.y]=vec4f(0); }` : ''}${sampleTileSize ? '\n    total[index] *= centerSampleWeight(x);' : ''}${guides ? `
    albedoSum[index]=vec4f(loadAlbedo(x,p.current)${sampleTileSize ? '*centerSampleWeight(x)' : ''},0.);
    normalSum[index]=vec4f(loadNormal(x,p.current)${sampleTileSize ? '*centerSampleWeight(x)' : ''},0.);` : ''}
${diagnostics ? '    for (var lane=0u; lane<12u; lane++) { atomicStore(&rejects[diagnosticBase(index)+lane],0u); }\n' : ''}    return;
  }
  if(p.stage==2u){ output[index]=vec4f(total[index].rgb/total[index].a,loadRadiance(x,p.current,p.size.x).a);${reflections ? `
    output[index] += vec4f(reflectedTotal[index].rgb/reflectedTotal[index].a,0.0);` : ''}${guides ? `
    albedoSum[index]/=total[index].a;
    normalSum[index]/=total[index].a;` : ''}${diagnostics ? `
    atomicStore(&rejects[diagnosticBase(index)+10u],bitcast<u32>(total[index].a));
    ${reflections ? 'atomicStore(&rejects[diagnosticBase(index)+11u],bitcast<u32>(reflectedTotal[index].a));' : ''}` : ''} return; }
  if(overflowMissing(x,p.current)){return;}
  let pos=surface(x,p.current,0u);
  if(pos.w<=0.0001){return;}
  var radius=f32(p.radiusMax);
  if((p.mode & 1u)!=0u){radius=clamp(f32(p.radiusMin)+f32(p.radiusMax-p.radiusMin)*max(coc(pos.w,p.current)-2.0,0.0),f32(p.radiusMin),f32(p.radiusMax));}
  let distance = abs(f32(p.delta));
  if (distance > radius) { return; }
  let material = surfaceMaterial(x);
  // A camera cut is a correspondence check, independent of radiance weights.
  let surfaceWindow = select(radius, surfaceRadius(radius, material), (p.mode & 4u) != 0u);
${diagnostics ? '  diagnosticTap(index,0u); diagnosticReason(index,3u,distance > surfaceWindow);\n' : ''}  ${reflections ? '' : 'if (distance > surfaceWindow) { return; }'}
  let path=traceMotion(vec2f(x),ident(x,p.current));
  let q=path.xyz;
  if(path.w<=.5){${reflections ? ' countReflectionTap(index,1u);' : ''}${diagnostics ? ' diagnosticReason(index,0u,true);' : ''}return;}
  let nearest=clamp(vec2i(floor(q.xy+0.5)),vec2i(0),vec2i(p.size)-1);
  let partial=(p.mode & 2u)!=0u;
  let reason=rejection(x,q,nearest,partial);
`;

// Keep the original tap and weighting expressions for the strict and round-1 controls.
export const directWindowWGSL = /* wgsl */ `${createWindowBindingsAndGeometry()}
${startWindowWGSL()}  if(reason!=0u || overflowMissing(nearest,p.source)){atomicAdd(&rejects[reason],1u);return;}
  atomicAdd(&rejects[0],1u);
  var weight=(surfaceWindow+1.0-distance)/(surfaceWindow+1.0);
  if(partial){weight*=footprintWeight(x,q.xy,nearest,q.z);}
  total[index]+=vec4f(radiance(nearest,p.source)*weight,weight);
}
`;

const windowGuidesWGSL = /* wgsl */ `
@group(0) @binding(11) var guides: texture_2d_array<f32>;
@group(0) @binding(12) var<storage, read_write> albedoSum: array<vec4f>;
@group(0) @binding(13) var<storage, read_write> normalSum: array<vec4f>;
fn loadAlbedo(at: vec2i, slot: u32) -> vec3f {
  // Captured albedo already includes the neutral white contribution of glass hits.
  return textureLoad(guides,at,i32(slot*2u),0).rgb;
}
fn loadNormal(at: vec2i, slot: u32) -> vec3f {
  let n=textureLoad(guides,at,i32(slot*2u+1u),0);
  // Decode before averaging, including zero vectors for misses. Retain the
  // length of the mean, which carries subpixel normal variation.
  return select(vec3f(0),(n.rgb-0.5)*2.0,n.a>0.0);
}
`;

// The native supplemental-sampling control can count the center at its actual
// sample count regardless of coverage, matching a center-only supplement.
export const createMixedWindowWGSL = (guides: boolean, reflections = false, sampleTileSize?: number, diagnostics = false, actualCenter = false, offAxis = false, endpointEligibility = false) => /* wgsl */ `${createWindowBindingsAndGeometry()}
${diagnostics ? windowDiagnosticsWGSL : ''}${guides ? windowGuidesWGSL : ''}${recoverHistoryWGSL(!!sampleTileSize || diagnostics)}${silhouetteConfidenceWGSL}
${sampleTileSize ? /* wgsl */ `
@group(0) @binding(${11 + (guides ? 3 : 0) + (reflections ? 3 : 0)}) var<storage, read> sampleTiles: array<u32>;
const SAMPLE_TILE_SIZE = ${sampleTileSize}u;
fn sampleTileGrid() -> vec2u {
  return (p.size+SAMPLE_TILE_SIZE-1u)/SAMPLE_TILE_SIZE;
}
fn sampleTileOffset(slot: u32) -> u32 {
  let grid = sampleTileGrid();
  return slot*(grid.x*grid.y+1u);
}
fn sampleWeight(at: vec2i, slot: u32, fullMatch: bool) -> f32 {
  let tile = vec2u(at)/SAMPLE_TILE_SIZE;
  let offset = sampleTileOffset(slot);
  let count = select(sampleTiles[offset], sampleTiles[offset+1u+tile.y*sampleTileGrid().x+tile.x], fullMatch);
  return f32(count)/f32(sampleTiles[sampleTileOffset(p.current)]);
}
// Coverage-dependent and recovered taps keep their base vote.
fn centerSampleWeight(at: vec2i) -> f32 {
  return sampleWeight(at,p.current,${actualCenter ? 'true' : 'hitCoverage(at,p.current)>=1.'});
}
fn fullCoverage(x: vec2i, at: vec2i) -> bool {
  return hitCoverage(x,p.current)>=1. && hitCoverage(at,p.source)>=1.;
}
fn neighborSampleWeight(x: vec2i, tap: HistoryTap) -> f32 {
  return sampleWeight(tap.at,p.source,fullCoverage(x,tap.at) && tap.support>=1. && !tap.recovered);
}
` : ''}${reflections ? reflectionWindowWGSL(guides ? 14 : 11, !!sampleTileSize, diagnostics, offAxis,
  endpointEligibility ? 14 + (guides ? 3 : 0) + Number(!!sampleTileSize) : undefined) : ''}${lightingConfidenceWGSL(reflections)}${startWindowWGSL(guides, reflections, sampleTileSize, diagnostics)}  var tap=HistoryTap(nearest,0.${sampleTileSize || diagnostics ? ',false' : ''});
  if(reason==0u){
    tap.support=1.;
    if(partial){tap.support=footprintWeight(x,q.xy,nearest,q.z);}
  }
  if((distance <= surfaceWindow) && partial && abs(p.delta)<=${temporalRecoveryRadius} && (reason>=5u || (reason==0u && tap.support<1.))){
    tap=recoverTap(x,pos,q,tap);
  }
${diagnostics ? `
  diagnosticReason(index,1u,distance <= surfaceWindow && tap.support<=0.);
  diagnosticReason(index,2u,distance <= surfaceWindow && tap.support>0. && overflowMissing(tap.at,p.source));
  diagnosticReason(index,11u,distance <= surfaceWindow && tap.support>0. && tap.support<.95);
  diagnosticReason(index,14u,distance <= surfaceWindow && reason==8u);
  diagnosticReason(index,15u,distance <= surfaceWindow && reason==9u);
` : ''}${reflections ? `  let accepted = distance <= surfaceWindow && tap.support>0. && !overflowMissing(tap.at,p.source);
  if (distance <= surfaceWindow) { atomicAdd(&rejects[select(reason,0u,accepted)],1u); }
  let tent = (radius+1.-distance)/(radius+1.);
  var weight = 0.;
  if (accepted) { weight = ((surfaceWindow+1.-distance)/(surfaceWindow+1.))*tap.support${sampleTileSize ? "*neighborSampleWeight(x,tap)" : ""}*${diagnostics ? 'observeConfidence(index,4u,lightingConfidence(x,tap.at,false))' : 'lightingConfidence(x,tap.at,false)'}; }
  let rgb = select(vec3f(0),skyCorrection(x,tap.at,pos,radiance(tap.at,p.source)),accepted);
  var surfaceConfidence = 1.;
  if (accepted) {
    weight *= ${diagnostics ? 'observeConfidence(index,5u,silhouetteConfidence(x,tap.at,pos,rgb))' : 'silhouetteConfidence(x,tap.at,pos,rgb)'};
    surfaceConfidence = dielectricSurfaceConfidence(x,q.xy,material);
  }
  accumulateReflection(x,index,tap,q,weight,rgb,tent,material.y,surfaceConfidence,hasGlossyDielectric(material));` : `  if(tap.support<=0. || overflowMissing(tap.at,p.source)){atomicAdd(&rejects[reason],1u);return;}
  atomicAdd(&rejects[0],1u);
  var weight=(surfaceWindow+1.-distance)/(surfaceWindow+1.)*tap.support${sampleTileSize ? '*neighborSampleWeight(x,tap)' : ''}*${diagnostics ? 'observeConfidence(index,4u,lightingConfidence(x,tap.at,false))' : 'lightingConfidence(x,tap.at,false)'};
  let rgb=skyCorrection(x,tap.at,pos,radiance(tap.at,p.source));
  weight *= ${diagnostics ? 'observeConfidence(index,5u,silhouetteConfidence(x,tap.at,pos,rgb))' : 'silhouetteConfidence(x,tap.at,pos,rgb)'};
${diagnostics ? '  if (weight>0.) { diagnosticTap(index,1u); diagnosticReason(index,13u,tap.recovered); }\n' : ''}  total[index]+=vec4f(rgb*weight,weight);` }${guides ? `
  if ((p.mode & 8u)!=0u) {
    albedoSum[index]+=vec4f(loadAlbedo(tap.at,p.source)*weight,0.);
    normalSum[index]+=vec4f(loadNormal(tap.at,p.source)*weight,0.);
  }` : ''}
}
`;

export const mixedWindowWGSL = createMixedWindowWGSL(false);

export interface InteractiveWindowOptions {
  /** @internal */ _jittered?: boolean;
  /** @internal */ _stationaryHistoryWeight?: number;
  /** @internal */ _fillEdges?: boolean;
  /** @internal */ _carryMixedHistory?: boolean;
  /** @internal */ _movingHistoryWeight?: number;
  /** @internal */ _validateMovingHistoryNeighborhood?: boolean;
  /** @internal */ _guideHistory?: {stationary: number; moving: number};
  /** @internal Accumulate demodulated luminance moments and history length beside the recursive history. Requires `_guideHistory`. */
  _moments?: boolean;
  /** @internal Accumulate the captured primary-hit specular radiance and its moments with the same weights. Requires `_moments`. */
  _specular?: boolean;
}

const interactiveEdgeFillWGSL = /* wgsl */ `
const EDGE_FILL_WEIGHT_LIMIT = 1.4;
const EDGE_FILL_PEAK_LIMIT = 2.;

fn edgePeak(rgb: vec3f) -> f32 {
  return max(rgb.x, max(rgb.y, rgb.z));
}

fn fillInteractiveEdge(x: vec2i, pos: vec4f, center: vec3f, sum: vec4f, color: vec3f) -> vec3f {
  if (edgePeak(center) > EDGE_FILL_PEAK_LIMIT) { return color; }
  let key = textureLoad(ids, x, i32(p.current), 0);
  let guide = packedGuide(x, p.current);
  let normal = surface(x, p.current, 1u).xyz;
  let offsets = array(vec2i(-1, 0), vec2i(1, 0), vec2i(0, -1), vec2i(0, 1));
  var count = 0u;
  var edge = false;
  var rgb = vec3f(0.);
  for (var i = 0u; i < 4u; i++) {
    let at = x + offsets[i];
    if (any(at < vec2i(0)) || any(at >= vec2i(p.size))) { continue; }
    // Bright samples can spread across the filter footprint and survive
    // OIDN's isolated-highlight guard. Leave those neighborhoods untouched.
    let tap = radiance(at, p.current);
    if (edgePeak(tap) > EDGE_FILL_PEAK_LIMIT) { return color; }
    let surfaceGuide = textureLoad(surfaces, at, i32(p.current * 2u), 0);
    let similarDepth = abs(surfaceGuide.w - pos.w) <= .005 * pos.w;
    if (any(textureLoad(ids, at, i32(p.current), 0) != key) ||
      dot(normal, surfaceGuide.xyz) < .97 || !similarDepth) {
      edge = edge || similarDepth;
      continue;
    }
    let sampleGuide = packedGuide(at, p.current);
    if ((sampleGuide & 255u) < 250u || abs(f32(sampleGuide >> 8u) - f32(guide >> 8u)) > 3. ||
      overflowMissing(at, p.current)) { continue; }
    rgb += tap;
    count++;
  }
  if (!edge || count < 3u) { return color; }
  let weight = EDGE_FILL_WEIGHT_LIMIT - sum.a;
  return (sum.rgb + weight * (rgb / f32(count))) / (sum.a + weight);
}
`;

const interactiveSurfaceHistoryWGSL = /* wgsl */ `
fn nearbySurfaceHistory(x: vec2i, q: vec3f, nearest: vec2i, normal: vec3f, requireCoverage: bool) -> vec4f {
  let nearestDepth = surface(nearest,p.source,0u).w;
  if (nearestDepth > .0001 && nearestDepth < q.z * .985) { return vec4f(0.); }
  let key = textureLoad(ids,x,i32(p.current),0);
  let currentAlbedo = f32(packedGuide(x,p.current)>>8u);
  var bestDistance = select(.75,.81,requireCoverage);
  var history = vec4f(0.);
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      let at = nearest + vec2i(dx,dy);
      if (!inFrame(vec2f(at))) { continue; }
      let offset = vec2f(at)-q.xy;
      let distance = dot(offset,offset);
      if (distance >= bestDistance || any(textureLoad(ids,at,i32(p.source),0) != key) ||
          (frameFlags(at,p.source) & (NEARER_FOREGROUND | HDR_MISSING)) != 0u) { continue; }
      let guide = textureLoad(surfaces,at,i32(p.source*2u),0);
      if (dot(guide.xyz,normal) < .97 || abs(guide.w-q.z) > .006*q.z) { continue; }
      let prior = previousWindow[u32(at.y)*p.size.x+u32(at.x)];
      if (prior.a <= 0.) { continue; }
      if (requireCoverage) {
        let packed = packedGuide(at,p.source);
        if ((packed&255u) < 250u || abs(f32(packed>>8u)-currentAlbedo) > 3. ||
            any(prior.rgb > vec3f(2.))) { continue; }
      }
      bestDistance = distance;
      let weight = select(min(prior.a,2.)*.5,
        .75*(1.-smoothstep(.3,.9,sqrt(distance)))*min(1.,prior.a),requireCoverage);
      history = vec4f(prior.rgb,weight);
    }
  }
  return history;
}
`;

const interactiveMixedHistoryWGSL = /* wgsl */ `
// Carry a separate estimate of the center-ray surface across a mixed beauty
// sample. Never use the mixed color to build that estimate.
fn carryMixedHistory(x: vec2i, q: vec3f, nearest: vec2i) -> vec4f {
  let normal = guideAt(q.xy,p.source,1u,ident(x,p.current),revisionAt(x,p.current));
  if (normal.w <= 0.) { return vec4f(0.); }
  return nearbySurfaceHistory(x,q,nearest,normal.xyz,false);
}
`;

const interactiveEdgeHistoryWGSL = /* wgsl */ `
// A valid center motion vector can land just outside the bilinear footprint
// of the matching surface. Give a nearby covered tap a bounded vote.
fn recoverInteractiveEdge(x: vec2i, pos: vec4f) -> vec4f {
  if (p.delta != -1 || (p.mode & (256u | 16u)) != 256u ||
      (frameFlags(x,p.current) & NEARER_FOREGROUND) != 0u) { return vec4f(0.); }
  let motion = motionSample(x,p.current);
  let landing = vec2f(x)+motion.xy;
  if (motion.w != 3. || motion.z <= .0001 || !inFrame(landing) ||
      abs(coc(pos.w,p.current)-coc(motion.z,p.source)) > .5) { return vec4f(0.); }
  let nearest = vec2i(floor(landing+.5));
  let prior = nearbySurfaceHistory(x,vec3f(landing,motion.z),nearest,surface(x,p.current,1u).xyz,true);
  return vec4f(prior.rgb*prior.a,prior.a);
}
`;

const interactiveNeighborhoodConfidenceWGSL = /* wgsl */ `
struct InteractivePatch {
  sum: vec3f,
  squares: vec3f,
  count: f32,
  hits: u32,
}

fn interactivePatchVote(stats: InteractivePatch, history: vec3f) -> f32 {
  if (stats.count < 5.) { return 0.; }
  // A coherent color change has little variance and gets a narrower tolerance.
  let mean = stats.sum/stats.count;
  let stderr = sqrt(max(vec3f(0.),stats.squares/stats.count-mean*mean)/(stats.count-1.));
  let scale = max(vec3f(.02),max(mean,history));
  let evidence = max(vec3f(0.),abs(mean-history)-2.*stderr)/scale;
  return 1.-smoothstep(.16,.38,max(evidence.x,max(evidence.y,evidence.z)));
}

fn interactivePatchSample(at: vec2i, key: vec4u, guide: vec4f, stats: ptr<function, InteractivePatch>) {
  if (!inFrame(vec2f(at)) || any(textureLoad(ids,at,i32(p.current),0) != key)) { return; }
  let flags = frameFlags(at,p.current);
  if ((flags & (NEARER_FOREGROUND | HDR_MISSING)) != 0u || ((flags>>2u)&255u) < 250u) { return; }
  let tap = textureLoad(surfaces,at,i32(p.current*2u),0);
  if (dot(tap.xyz,guide.xyz) < .98 || abs(tap.w-guide.w) > .015*guide.w) { return; }
  let rgb = radiance(at,p.current);
  (*stats).sum += rgb;
  (*stats).squares += rgb*rgb;
  (*stats).count += 1.;
  (*stats).hits += u32(any(rgb > vec3f(0.)));
}

fn interactiveNeighborhoodConfidence(x: vec2i, history: vec3f, current: vec3f) -> f32 {
  let key = textureLoad(ids,x,i32(p.current),0);
  let guide = textureLoad(surfaces,x,i32(p.current*2u),0);
  var stats = InteractivePatch(current,current*current,1.,u32(any(current > vec3f(0.))));
  for (var dy = -1; dy <= 1; dy++) {
    for (var dx = -1; dx <= 1; dx++) {
      if (dx == 0 && dy == 0) { continue; }
      interactivePatchSample(x+vec2i(dx,dy),key,guide,&stats);
    }
  }
  let vote = interactivePatchVote(stats,history);
  // A small patch can miss every indirect sample on a dark surface. Require
  // evidence from the surrounding ring before retaining extra history.
  if (vote >= .95 || stats.count < 5. || stats.hits > 1u || any(history > vec3f(.04))) { return vote; }
  for (var d = -2; d <= 2; d++) {
    interactivePatchSample(x+vec2i(d,-2),key,guide,&stats);
    interactivePatchSample(x+vec2i(d,2),key,guide,&stats);
    if (abs(d) == 2) { continue; }
    interactivePatchSample(x+vec2i(-2,d),key,guide,&stats);
    interactivePatchSample(x+vec2i(2,d),key,guide,&stats);
  }
  return select(vote,max(vote,interactivePatchVote(stats,history)),stats.hits >= 2u);
}
`;

const interactiveMotionConfidenceWGSL = (validateNeighborhood: boolean) => /* wgsl */ `
${validateNeighborhood ? interactiveNeighborhoodConfidenceWGSL : ''}
struct MovingHistoryConfidence {
  vote: f32,
  corroboration: f32,
}

fn interactiveMotionConfidence(x: vec2i, q: vec3f, nearest: vec2i, tap: HistoryTap, history: vec3f) -> MovingHistoryConfidence {
  // Long history requires a complete footprint. Keep the nearest texel so
  // successive frames do not repeatedly resample the same history.
  if (tap.support < 1. || any(tap.at != nearest) || hitCoverage(tap.at,p.source) < .98 ||
      ((frameFlags(x,p.current) | frameFlags(tap.at,p.source)) & NEARER_FOREGROUND) != 0u) { return MovingHistoryConfidence(0.,0.); }
  let offset = abs(q.xy-vec2f(nearest));
  let normal = dot(surface(x,p.current,1u).xyz,surface(tap.at,p.source,1u).xyz);
  let depthError = abs(surface(tap.at,p.source,0u).w-q.z)/q.z;
  let luma = vec3f(.2126,.7152,.0722);
  let current = radiance(x,p.current);
  let y = dot(current,luma);
  let oldY = dot(history,luma);
  let contrast = max(y,oldY)/max(.02,min(y,oldY));
${validateNeighborhood ? /* wgsl */ `  let shiftVote = 1.-smoothstep(.18,.45,max(offset.x,offset.y));
  let geometryVote = (1.-smoothstep(.0025,.009,depthError)) * smoothstep(.97,.99,normal);
  let contrastVote = 1.-smoothstep(1.6,4.,contrast);
  let pointVote = shiftVote*contrastVote;
  var corroboration = 0.;
  if (pointVote < .95 && geometryVote > .15) {
    corroboration = interactiveNeighborhoodConfidence(x,history,current);
  }
  return MovingHistoryConfidence(geometryVote*max(pointVote,corroboration),geometryVote*corroboration);` : /* wgsl */ `  let albedo = abs(f32(packedGuide(x,p.current)>>8u)-f32(packedGuide(tap.at,p.source)>>8u));
  let vote = (1.-smoothstep(.18,.45,max(offset.x,offset.y))) * (1.-smoothstep(.0025,.009,depthError)) *
    smoothstep(.97,.99,normal) * (1.-smoothstep(2.,6.,albedo)) * (1.-smoothstep(1.6,4.,contrast));
  return MovingHistoryConfidence(vote,0.);`}
}
`;

const interactiveGuideHistoryWGSL = (stationary: number, moving: number, jittered: boolean) => /* wgsl */ `
@group(0) @binding(13) var currentGuides: texture_2d_array<f32>;
@group(0) @binding(14) var<storage, read_write> albedoHistory: array<vec2u>;

fn interactiveGuideIndex(at: vec2i, bank: u32) -> u32 {
  return (bank*p.size.y+u32(at.y))*p.size.x+u32(at.x);
}

fn blendInteractiveAlbedo(q: vec3f, x: vec2i, tap: HistoryTap, current: vec4f) -> vec4f {
  let clear = ((frameFlags(x,p.current) | frameFlags(tap.at,p.source)) & NEARER_FOREGROUND) == 0u;
  if ((p.mode & (256u | 16u)) != 256u || tap.support < 1. || hitCoverage(tap.at,p.source) < .98 || !clear) {
    return current;
  }
  let source = albedoHistory[interactiveGuideIndex(tap.at,1u-p.guideBank)];
  let bw = unpack2x16float(source.y);
  let motion = length(q.xy-vec2f(x)${jittered ? ' - p.jitterMotion' : ''});
  let cap = mix(f32(${stationary}),f32(${moving}),smoothstep(.15,.75,motion));
  let weight = min(bw.y,max(0.,cap-1.));
  let previous = vec3f(unpack2x16float(source.x),bw.x);
  return vec4f(mix(current.rgb,previous,weight/(1.+weight)),weight+1.);
}
`;

// First and second moments of the current sample's luminance, demodulated by
// its own albedo guide, blended with the reprojected moments at the same
// weight as the radiance history. The third component is the history length
// and the fourth a fast luminance history of at most FAST_HISTORY frames,
// which the filter uses to clamp the long history.
// Banks start at 256-byte boundaries so the filter can bind one bank by offset.
const interactiveBankWGSL = (stride: number) => /* wgsl */ `
fn interactiveBank(bank: u32, stride: u32) -> u32 {
  return bank*((stride*p.size.x*p.size.y+15u)/16u*16u);
}
fn previousMoment(index: u32) -> u32 { return interactiveBank(1u-p.guideBank,${stride}u)+${stride}u*index; }
fn currentMoment(index: u32) -> u32 { return interactiveBank(p.guideBank,${stride}u)+${stride}u*index; }
`;

const fastHistoryWGSL = /* wgsl */ `
const FAST_HISTORY = 3.;
fn fastHistory(current: f32, previous: f32, weight: f32) -> f32 {
  let fast = min(weight,FAST_HISTORY-1.);
  return (current+previous*fast)/(1.+fast);
}
`;

const interactiveMomentsWGSL = /* wgsl */ `
@group(0) @binding(15) var<storage, read_write> moments: array<vec4f>;
${interactiveBankWGSL(1)}${fastHistoryWGSL}
fn accumulateMoments(x: vec2i, rgb: vec3f, tap: vec4f, cap: f32) -> vec4f {
  let base = max(textureLoad(currentGuides,x,0,0).rgb,vec3f(.02));
  let luminance = dot(rgb/base,vec3f(.2126,.7152,.0722));
  let current = vec2f(luminance,luminance*luminance);
  if (!(abs(luminance) < 3.0e18)) { return vec4f(0.,0.,1.,0.); }
  let weight = max(tap.z,0.);
  return vec4f((current+tap.xy)/(1.+weight),min(1.+weight,cap+1.),fastHistory(luminance,tap.w,weight));
}
`;

// The same with the captured specular share split from the diffuse remainder.
// A direct tap of the raw frame takes the current frame's specular fraction.
const interactiveSpecularMomentsWGSL = /* wgsl */ `
@group(0) @binding(15) var<storage, read_write> moments: array<vec4f>;
// Two banks of accumulated specular radiance, then the current frame's input.
@group(0) @binding(16) var<storage, read_write> specular: array<vec4f>;
${interactiveBankWGSL(2)}${fastHistoryWGSL}
fn accumulateSpecular(x: vec2i, index: u32, rgb: vec3f, sum: vec4f, tap: vec4f, tapSpecular: vec4f, tapSpecularMoments: vec4f, cap: f32) {
  let input = specular[interactiveBank(2u,1u)+index];
  let base = max(textureLoad(currentGuides,x,0,0).rgb,vec3f(.02));
  let diffuse = dot(max(rgb-input.rgb,vec3f(0.))/base,vec3f(.2126,.7152,.0722));
  let recursive = tap.z > 0.;
  let weight = max(tap.z,0.);
  let tapWeight = max(sum.a-1.,0.);
  let fraction = clamp(input.rgb/max(rgb,vec3f(1e-6)),vec3f(0.),vec3f(1.));
  let other = select((sum.rgb-rgb)*fraction,tapSpecular.rgb,recursive);
  let value = (input.rgb+select(vec3f(0.),other,tapWeight > 0.))/max(sum.a,1.);
  specular[interactiveBank(p.guideBank,1u)+index] = vec4f(select(vec3f(0.),value,all(abs(value) < vec3f(3.0e18))),0.);
  if (!(abs(diffuse) < 3.0e18) || !(abs(input.a) < 3.0e18)) {
    moments[currentMoment(index)] = vec4f(0.,0.,1.,0.);
    moments[currentMoment(index)+1u] = vec4f(0.);
    return;
  }
  moments[currentMoment(index)] = vec4f((vec2f(diffuse,diffuse*diffuse)+tap.xy)/(1.+weight),min(1.+weight,cap+1.),
    fastHistory(diffuse,tap.w,weight));
  // The specular tap moments arrive scaled by the tap weight.
  let previous = select(vec4f(0.),tapSpecularMoments/max(weight,1e-6),recursive);
  moments[currentMoment(index)+1u] = vec4f((vec2f(input.a,input.a*input.a)+previous.xy*weight)/(1.+weight),
    fastHistory(input.a,previous.z,weight),0.);
}
`;

const interactiveMotionTraceWGSL = /* wgsl */ `
fn traceInteractiveMotion(x: vec2i) -> vec4f {
  // The first sample is exactly at the current texel center. The adjacent
  // bilinear taps have zero weight, and the caller already checked the hit.
  let key = textureLoad(ids,x,i32(p.current),0);
  let rawNormal = textureLoad(surfaces,x,i32(p.current*2u),0).xyz;
  let normalLen2 = dot(rawNormal,rawNormal);
  var motion = motionSample(x,p.current);
  var q = vec2f(x)+motion.xy;
  if (motion.w != 3. || !(normalLen2 > 1e-8)) { return vec4f(0.); }
  let normal = rawNormal * inverseSqrt(normalLen2);
  let previous = select(p.current-1u,arrayLength(&cameras)-1u,p.current == 0u);
  let first = select(p.source,previous,p.delta == -2);
  let landing = guideAt(q,first,1u,key.xyz,key.w);
  if (landing.w <= 0. || !(dot(normal,landing.xyz) >= .95)) { return vec4f(0.); }
  if (p.delta == -2) {
    // The first landing already sampled this step's source normal.
    motion = motionAt(q,first,key.xyz,key.w);
    if (motion.w != 3. || !(dot(landing.xyz,landing.xyz) >= .95)) { return vec4f(0.); }
    q += motion.xy;
    let end = guideAt(q,p.source,1u,key.xyz,key.w);
    if (end.w <= 0. || !(dot(landing.xyz,end.xyz) >= .95)) { return vec4f(0.); }
  }
  return vec4f(q,motion.z,1.);
}
`;

// Seed and resolve the one-frame pass in place. A second pass touches only
// smooth metals, which use direct taps and never feed the recursive state.
export function createInteractiveWindowWGSL(recursive: boolean, options: InteractiveWindowOptions = {}) {
  const stationaryHistoryWeight = options._stationaryHistoryWeight ?? 0;
  const movingHistoryWeight = recursive ? options._movingHistoryWeight ?? 0 : 0;
  const fillEdges = recursive && options._fillEdges;
  const carryMixed = recursive && options._carryMixedHistory;
  const guideHistory = recursive ? options._guideHistory : undefined;
  const moments = !!guideHistory && !!options._moments;
  const specular = moments && !!options._specular;
  const maxWeight = Math.max(stationaryHistoryWeight, movingHistoryWeight);
  const historyCap = maxWeight > 0 ? `max(f32(p.radiusMax),f32(${maxWeight}))` : 'f32(p.radiusMax)';
  const adjustHistory = stationaryHistoryWeight > 0 || movingHistoryWeight > 0;
  const needsMaterialClass = fillEdges || movingHistoryWeight > 0;
  const jittered = options._jittered === true;
  return /* wgsl */ `${createWindowBindingsAndGeometry(true, jittered)}
${interactiveMotionTraceWGSL}
${recoverHistoryWGSL(false)}${lightingConfidenceWGSL(false)}
${recursive ? /* wgsl */ `
@group(0) @binding(11) var<storage, read> previousWindow: array<vec4f>;
@group(0) @binding(12) var<storage, read_write> currentWindow: array<vec4f>;
` : ''}
${guideHistory ? interactiveGuideHistoryWGSL(guideHistory.stationary,guideHistory.moving,jittered) : ''}
${moments ? (specular ? interactiveSpecularMomentsWGSL : interactiveMomentsWGSL) : ''}
${fillEdges ? interactiveEdgeFillWGSL + interactiveEdgeHistoryWGSL : ''}
${carryMixed || fillEdges ? interactiveSurfaceHistoryWGSL : ''}
${carryMixed ? interactiveMixedHistoryWGSL : ''}
${movingHistoryWeight > 0 ? interactiveMotionConfidenceWGSL(!!options._validateMovingHistoryNeighborhood) : ''}
fn interactiveTap(x: vec2i, pos: vec4f, radius: f32, useRecursive: bool${needsMaterialClass ? ', roughNonMetal: bool' : ''}${carryMixed ?
  ', carried: ptr<function, vec4f>, mixedDirect: ptr<function, bool>' : ''}${guideHistory ? ', albedo: ptr<function, vec4f>' : ''}${moments ? ', tapMoments: ptr<function, vec4f>' : ''}${specular ? ', tapSpecular: ptr<function, vec4f>, tapSpecularMoments: ptr<function, vec4f>' : ''}) -> vec4f {
  let countCoverage = (p.mode & 64u) != 0u;
  if (countCoverage && (frameFlags(x,p.current) & CENTER_HIT) != 0u) {
    atomicAdd(&rejects[1],1u);
  }
  if (pos.w <= .0001 || overflowMissing(x,p.current)) { return vec4f(0); }
  let path = traceInteractiveMotion(x);
  if (path.w <= .5) {
${fillEdges ? '    if (useRecursive && roughNonMetal) { return recoverInteractiveEdge(x,pos); }\n' : ''}    return vec4f(0);
  }
  let q = path.xyz;
  ${jittered ? 'var' : 'let'} nearest = clamp(vec2i(floor(q.xy+.5)),vec2i(0),vec2i(p.size)-1);
${jittered ? /* wgsl */ `  // For a still surface, prefer the same pixel if its prior jittered
  // sample also passes the geometry tests. This avoids shift-induced feedback.
  if (p.delta == -1 && length(q.xy - vec2f(x) - p.jitterMotion) < .10 &&
      rejection(x,q,x,true) == 0u && hitCoverage(x,p.source) >= .98) {
    nearest = x;
  }
` : ''}
  let reason = rejection(x,q,nearest,true);
${carryMixed ? /* wgsl */ `  if (!useRecursive && (p.mode & (256u | 16u)) == 256u && hitCoverage(x,p.current) < .98 &&
      (frameFlags(x,p.current) & NEARER_FOREGROUND) == 0u && reason != 3u && reason != 4u) {
    *carried = carryMixedHistory(x,q,nearest);
  }
` : ''}  var tap = HistoryTap(nearest,0.);
  if (reason == 0u) { tap.support = footprintWeight(x,q.xy,nearest,q.z); }
  if (reason >= 5u || (reason == 0u && tap.support < 1.)) { tap = recoverTap(x,pos,q,tap); }
  if (tap.support <= 0. || overflowMissing(tap.at,p.source)) { return vec4f(0); }
${guideHistory ? `  if (useRecursive && all(tap.at == nearest)) { *albedo = blendInteractiveAlbedo(q,x,tap,*albedo); }
` : ''}  if (countCoverage) { atomicAdd(&rejects[0],1u); }
  let distance = abs(f32(p.delta));
  var weight = (radius+1.-distance)/(radius+1.)*tap.support*lightingConfidence(x,tap.at,false);
  var rgb = skyCorrection(x,tap.at,pos,radiance(tap.at,p.source));
${recursive ? /* wgsl */ `  if (useRecursive && (p.mode & 256u) != 0u) {
    let sourceIndex = u32(tap.at.y)*p.size.x+u32(tap.at.x);
    let previous = previousWindow[sourceIndex];
    if (previous.a > 0.) {
      rgb = previous.rgb;
${moments ? `      let previousMoments = moments[previousMoment(sourceIndex)];\n      *tapMoments = vec4f(previousMoments.xy,1.,previousMoments.w);\n` : ''}${specular ? `      *tapSpecular = specular[interactiveBank(1u-p.guideBank,1u)+sourceIndex];
      *tapSpecularMoments = moments[previousMoment(sourceIndex)+1u];
` : ''}${adjustHistory ? /* wgsl */ `      let motion = length(q.xy-vec2f(x)${jittered ? ' - p.jitterMotion' : ''});
      var cap = mix(radius,max(radius,f32(${stationaryHistoryWeight})),1.-smoothstep(.15,.75,motion));
${movingHistoryWeight > 0 ? /* wgsl */ `      var softLimit = 0.;
      if (motion > .15 && roughNonMetal) {
        let confidence = interactiveMotionConfidence(x,q,nearest,tap,previous.rgb);
        cap = max(cap,mix(radius,max(radius,f32(${movingHistoryWeight})),confidence.vote));
        if ((p.mode & 16u) == 0u) { softLimit = .75*smoothstep(.3,.7,confidence.corroboration); }
      }
` : ''}
      // Raising the cap alone cannot exceed the steady-state weight of the
      // original decay. Use the longer tent span for the recursive tap.
      let retained = ${movingHistoryWeight > 0
        ? 'mix(min(previous.a,cap),previous.a,softLimit)' : 'min(previous.a,cap)'};
      weight *= retained*(cap/(cap+1.))/(radius/(radius+1.));` :
      '      weight *= previous.a;'}
    }${carryMixed ? ` else {
      *mixedDirect = hitCoverage(tap.at,p.source) < .98;
    }` : ''}
  }
` : ''}${moments ? `  if ((*tapMoments).z > 0.) { *tapMoments = vec4f((*tapMoments).xy*weight,weight,(*tapMoments).w); }
` : ''}${specular ? `  if ((*tapMoments).z > 0.) { *tapSpecular *= weight; *tapSpecularMoments *= weight; }
` : ''}  return vec4f(rgb*weight,weight);
}

@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g:vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let x = vec2i(g.xy);
  let index = g.y*p.size.x+g.x;
  let material = surfaceMaterial(x);
  let smoothMetal = material.y > METALLIC_THRESHOLD && material.x < .24;
  if (p.stage == 1u && !smoothMetal) { return; }

  let pos = surface(x,p.current,0u);
  let center = loadRadiance(x,p.current,p.size.x);
${guideHistory ? `  var albedo = vec4f(textureLoad(currentGuides,x,0,0).rgb,1.);
` : ''}  // Feed back the beauty sample only when its coverage agrees with the center hit.
  let useRecursive = !smoothMetal && pos.w > .0001 && !overflowMissing(x,p.current) && hitCoverage(x,p.current) >= .98;
${carryMixed ? `  var carried = vec4f(0.);
  var mixedDirect = false;
` : ''}${moments ? `  var tapMoments = vec4f(0.);
` : ''}${specular ? `  var tapSpecular = vec4f(0.);
  var tapSpecularMoments = vec4f(0.);
` : ''}  var sum = vec4f(center.rgb,1.);
  if (p.stage == 1u) { sum = total[index]; }
  if (p.delta < 0) {
${needsMaterialClass ? '    let roughNonMetal = material.y <= METALLIC_THRESHOLD && material.x >= .24;\n' : ''}    sum += interactiveTap(
      x,pos,surfaceRadius(f32(p.radiusMax),material),useRecursive${needsMaterialClass ? ',roughNonMetal' : ''}${carryMixed ? ',&carried,&mixedDirect' : ''}${guideHistory ? ',&albedo' : ''}${moments ? ',&tapMoments' : ''}${specular ? ',&tapSpecular,&tapSpecularMoments' : ''});
  }
  let color = sum.rgb/sum.a;
${fillEdges ? /* wgsl */ `  // Fill thin gaps in history for the denoiser input. Keep the recursive
  // history local to the reprojected samples so the spatial fill cannot spread.
  var filtered = color;
  if (p.delta < 0 && useRecursive && !hasGlossyDielectric(material) && sum.a < EDGE_FILL_WEIGHT_LIMIT) {
    filtered = fillInteractiveEdge(x,pos,center.rgb,sum,color);
  }
  output[index] = vec4f(filtered,center.a);` : '  output[index] = vec4f(color,center.a);'}
  if (p.stage == 0u) {
    total[index] = sum;
${guideHistory ? `    albedoHistory[interactiveGuideIndex(x,p.guideBank)] = vec2u(pack2x16float(albedo.rg),pack2x16float(albedo.ba));
` : ''}${moments && !specular ? `    moments[currentMoment(index)] = accumulateMoments(x,center.rgb,select(vec4f(0.),tapMoments,useRecursive),${historyCap});
` : ''}${specular ? `    accumulateSpecular(x,index,center.rgb,sum,select(vec4f(0.),tapMoments,useRecursive),tapSpecular,tapSpecularMoments,${historyCap});
` : ''}${carryMixed ? /* wgsl */ `    // A direct mixed tap may affect this frame's output but must never feed back.
    let accumulated = vec4f(color,min(sum.a,${historyCap}));
    let coveredHistory = select(accumulated,vec4f(center.rgb,1.),mixedDirect);
    currentWindow[index] = select(carried,coveredHistory,useRecursive);
` : recursive ? `    currentWindow[index] = vec4f(color,select(0.,min(sum.a,${historyCap}),useRecursive));\n` : ''}  }
}
`;
}
