import {frameCorrespondence} from './frame-inputs.wgsl.js';
import {framePixelStruct} from './layout.js';
export default `${framePixelStruct('FramePixel')}
@group(0) @binding(0) var<storage, read> pixels: array<FramePixel>;
@group(0) @binding(1) var color: texture_storage_2d<rgba32float, write>;
@group(0) @binding(2) var normal: texture_storage_2d<rgba32float, write>;
@group(0) @binding(3) var depth: texture_storage_2d<r32float, write>;
@group(0) @binding(4) var validity: texture_storage_2d<r32uint, write>;
@group(0) @binding(5) var diffuse: texture_storage_2d<rgba32float, write>;
@group(0) @binding(6) var specular: texture_storage_2d<rgba32float, write>;
@group(0) @binding(7) var motion: texture_storage_2d<rg32float, write>;
${frameCorrespondence}
@group(0) @binding(8) var<uniform> correspondence: Correspondence;
@group(0) @binding(9) var<storage, read> previousPixels: array<FramePixel>;
@group(0) @binding(10) var<storage,read> stableMetadata: array<u32>;
@group(0) @binding(11) var<storage,read> previousIds: array<vec4u>;
@group(0) @binding(12) var<storage,read_write> stableIds: array<vec4u>;
@group(0) @binding(13) var viewportMotion: texture_storage_2d<rgba32float, write>;
fn stableMatrix(offset:u32)->mat4x4f {
  return mat4x4f(bitcast<vec4f>(vec4u(stableMetadata[offset],stableMetadata[offset+1u],stableMetadata[offset+2u],stableMetadata[offset+3u])),
    bitcast<vec4f>(vec4u(stableMetadata[offset+4u],stableMetadata[offset+5u],stableMetadata[offset+6u],stableMetadata[offset+7u])),
    bitcast<vec4f>(vec4u(stableMetadata[offset+8u],stableMetadata[offset+9u],stableMetadata[offset+10u],stableMetadata[offset+11u])),
    bitcast<vec4f>(vec4u(stableMetadata[offset+12u],stableMetadata[offset+13u],stableMetadata[offset+14u],stableMetadata[offset+15u])));
}
fn stableIdentity(pixel:FramePixel)->vec4u {
  if(correspondence.enabled.y==0u || (pixel.identity.w&1u)==0u){return vec4u(0xffffffffu);}
  let o=52u+pixel.identity.x*24u;
  return vec4u(stableMetadata[o],stableMetadata[o+1u],stableMetadata[stableMetadata[16u]+u32(pixel.barycentricsFace.w)],stableMetadata[stableMetadata[17u]+pixel.identity.y]);
}
// Returns prev-current in unjittered input pixels. The lookup into the previous
// sampled image removes its jitter once; it never adds jitter to the motion.
struct FrameMotion { raw: vec3f, accepted: bool }
fn cameraMotion(pixel: FramePixel, size: vec2u) -> FrameMotion {
    let invalid = FrameMotion(vec3f(0., 0., -max(pixel.positionDepth.w, 0.)), false);
    if (correspondence.enabled.x == 0u || (pixel.identity.w & 33u) != 1u) { return invalid; }
    let position = vec4f(pixel.positionDepth.xyz, 1.0);
    let a = correspondence.currentViewProjection * position;
    var oldPosition=position;
    var oldNormal=pixel.geometricNormal.xyz;
    if(correspondence.enabled.y!=0u){
      let offset=52u+pixel.identity.x*24u;
      if(stableMetadata[offset+2u]==0u){return invalid;}
      let transform=stableMatrix(offset+4u);oldPosition=transform*position;
      let a=transform[0].xyz;let b=transform[1].xyz;let c=transform[2].xyz;
      oldNormal=normalize(mat3x3f(cross(b,c),cross(c,a),cross(a,b))*oldNormal/dot(a,cross(b,c)));
    }
    let b = correspondence.previousViewProjection * oldPosition;
    if (a.w <= 0.0 || b.w <= 0.0 || !all(abs(a) < vec4f(3.402823e38))
        || !all(abs(b) < vec4f(3.402823e38))) { return invalid; }
    let current = a.xyz / a.w;
    let previous = b.xyz / b.w;
    if (abs(previous.z) > 1.0 || abs(current.z) > 1.0) { return invalid; }
    let scale = vec2f(size);
    let currentPixel = vec2f(current.x * 0.5 + 0.5, 0.5 - current.y * 0.5) * scale;
    let previousPixel = vec2f(previous.x * 0.5 + 0.5, 0.5 - previous.y * 0.5) * scale;
    let previousDepth = dot(oldPosition.xyz - correspondence.previousEye.xyz, correspondence.previousForward.xyz);
    if (!(previousDepth > 0.0)) { return invalid; }
    let raw = FrameMotion(vec3f(previousPixel-currentPixel, previousDepth-pixel.positionDepth.w), false);
    let lookup = previousPixel - correspondence.previousJitter.xy;
    if (any(lookup < vec2f(0.0)) || any(lookup >= scale)) { return raw; }
    let p = vec2u(floor(lookup));
    let sample = previousPixels[p.x + (size.y - 1u - p.y) * size.x];
    if ((sample.identity.w & 33u) != 1u) {return raw;}
    if(correspondence.enabled.y!=0u){
      if(any(previousIds[p.x+(size.y-1u-p.y)*size.x].xy!=stableIdentity(pixel).xy)){return raw;}
    }else if(any(sample.identity.xy!=pixel.identity.xy)){return raw;}
    if (abs(previousDepth - sample.positionDepth.w) > max(1e-4, abs(previousDepth) * 1e-3)
        || dot(sample.geometricNormal.xyz, oldNormal) < 0.9) { return raw; }
    return FrameMotion(raw.raw, true);
}
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) p: vec3u) {
    let size = textureDimensions(color);
    if (any(p.xy >= size)) { return; }
    // The integrator stores bottom-row-first; all frame textures are top-row-first.
    let index = p.x + (size.y - 1u - p.y) * size.x;
    let pixel = pixels[index];
    let alpha = select(1.0, pixel.noisyColor.a, correspondence.enabled.z != 0u);
    textureStore(color, vec2i(p.xy), vec4f(pixel.noisyColor.rgb, alpha));
    textureStore(normal, vec2i(p.xy), pixel.normalRoughness);
    textureStore(depth, vec2i(p.xy), vec4f(pixel.positionDepth.w));
    let correspondenceMotion = cameraMotion(pixel, size);
    var raw = vec4f(correspondenceMotion.raw, 0.);
    var flags = pixel.identity.w;
    if ((flags & 1u) != 0u) {
        flags |= select(64u, 2u, correspondenceMotion.accepted);
    } else {
        // Trace uses this slot for miss motion until we publish the stable identity.
        raw = bitcast<vec4f>(stableIds[index]);
    }
    stableIds[index] = stableIdentity(pixel);
    textureStore(motion, vec2i(p.xy), vec4f(select(vec2f(0.0), correspondenceMotion.raw.xy, correspondenceMotion.accepted), 0.0, 0.0));
    textureStore(viewportMotion, vec2i(p.xy), raw);
    textureStore(validity, vec2i(p.xy), vec4u(flags));
    textureStore(diffuse, vec2i(p.xy), pixel.diffuseAlbedo);
    textureStore(specular, vec2i(p.xy), pixel.specularAlbedo);
}
`;
