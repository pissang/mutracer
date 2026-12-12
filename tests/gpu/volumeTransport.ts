import {createVolumeMediumWgsl, createVolumePrimaryWgsl} from '../../src/renderer/wgsl/chunks/volume.wgsl';
import {createVolumeGlsl, createVolumeGuidesGlsl, createVolumePrimaryGlsl} from '../../src/renderer/glsl/chunks/volume.glsl';
import {checkVolumeNoiseValues, runVolumeShader} from './volumeNoise';

// Exercise the retained shader chunks independently of the disabled scene API.
// A fixed stream exhausts tracking in the empty first half of a dense box.
// The back half is either solid or empty. The two guide records have optical
// depths log(2) and log(4), and are deliberately stored back to front. Two
// overlapping media with optical depths 300 and 100 must mix by depth beyond
// the tracking floor. The camera query skips a null sheet at z = 2 and stops
// at a null sheet at z = 1 that is not camera coverage; it must start from no
// source triangle and test single-sided faces.
const wgsl = /* wgsl */ `
const INF = 1e30;
struct Ray {o: vec3f, d: vec3f}
struct RayTraceAuxiliary {albedo: vec3f, normal: vec3f, isBlank: bool}
struct VolumeRecord {
  worldToLocal: mat4x4f, colorAnisotropy: vec4f, params: vec4f,
  noiseSizeOctaves: vec4f, noiseOffsetCoverage: vec4f, noiseParams: vec4f
}
struct Scene {volumeCount: i32, volumeRecords: array<VolumeRecord, 2>}
var<private> rtUniform: Scene;
fn hashedSample(tag: u32) -> f32 { return 0.5; }
fn volumeNoiseMask(p: vec3f, size: vec4f, offset: vec4f, softness: f32, warp: f32) -> f32 {
  return select(0.0, 1.0, p.z < offset.z);
}
struct SurfaceInteraction {
  hit: bool, position: vec3f, triangleIndex: i32, instanceIndex: i32,
  materialIndex: i32, uv: vec2f, uv1: vec2f, vertexColor: vec4f
}
struct OpenPbrResolvedMaterial {alpha: f32, materialType: i32}
var<private> query: vec4f;
fn intersectScene(ray: Ray, si: ptr<function, SurfaceInteraction>, depth: i32, doubleSided: bool, refraction: bool, coincident: bool) {
  if (query.w == 0.0) { query.y = f32((*si).triangleIndex); }
  query.w += 1.0;
  if (doubleSided) { query.z += 1.0; }
  let layer = select(1, 0, ray.o.z > 2.0);
  *si = SurfaceInteraction(true, vec3f(0, 0, 2.0 - f32(layer)), layer, 0, layer, vec2f(0), vec2f(0), vec4f(0));
}
fn getMaterial(ma: ptr<function, OpenPbrResolvedMaterial>, index: i32, uv: vec2f, uv1: vec2f, instance: i32, color: vec4f) {
  *ma = OpenPbrResolvedMaterial(0.0, index);
}
fn alphaCoverageMaterial(materialType: i32, fromEye: bool) -> bool { return fromEye && materialType == 0; }
fn transmissionRayOrigin(p: vec3f, d: vec3f, o: vec3f) -> vec3f { return p + d * 1e-3; }
${createVolumeMediumWgsl(true)}
${createVolumePrimaryWgsl(4)}
@group(0) @binding(0) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let ray = Ray(vec3f(0,0,3), vec3f(0,0,-1));
  var v: VolumeRecord;
  v.worldToLocal = mat4x4f(vec4f(1,0,0,0), vec4f(0,1,0,0), vec4f(0,0,1,0), vec4f(0,0,0,1));
  if (id.x == 5u) {
    var si: SurfaceInteraction; var ma: OpenPbrResolvedMaterial;
    si.triangleIndex = 7;
    volumePrimary(ray, &si, &ma);
    output[id.x] = vec4f(f32(si.materialIndex), query.yzw);
    return;
  }
  if (id.x == 4u) {
    rtUniform.volumeCount = 2;
    v.params.x = 150.0; v.colorAnisotropy = vec4f(1,0,0,0);
    rtUniform.volumeRecords[0] = v;
    v.params.x = 50.0; v.colorAnisotropy = vec4f(0,0,1,0);
    rtUniform.volumeRecords[1] = v;
    var aux: RayTraceAuxiliary;
    aux.normal.z = 1.0;
    volumeGuides(ray, 10.0, &aux);
    output[id.x] = vec4f(aux.albedo, aux.normal.z);
    return;
  }
  if (id.x < 2u) {
    v.params.x = 100.0;
    v.noiseParams.z = 1.0;
    v.noiseOffsetCoverage.z = select(0.0, -2.0, id.x == 1u);
    rtUniform.volumeCount = 1;
    rtUniform.volumeRecords[0] = v;
    let t = volumeDeltaDistance(ray, v, volumeInterval(ray, v, 10.0), 0.5, 0u);
    output[id.x] = vec4f(min(t, 10.0), volumeShadowTransmittance(ray, 10.0), 0, 0);
    return;
  }
  rtUniform.volumeCount = 2;
  v.params.x = log(2.0) / 2.0;
  v.colorAnisotropy.r = 1.0;
  rtUniform.volumeRecords[1] = v;
  v.worldToLocal[3].z = select(3.0, 0.0, id.x == 3u);
  v.params.x *= 2.0;
  v.colorAnisotropy = vec4f(0,0,1,0);
  rtUniform.volumeRecords[0] = v;
  var aux: RayTraceAuxiliary;
  aux.normal.z = 1.0;
  volumeGuides(ray, 10.0, &aux);
  output[id.x] = vec4f(aux.albedo, aux.normal.z);
}`;

const glsl = /* glsl */ `#version 300 es
precision highp float;
precision highp int;
out vec4 color;
const float INF = 1e30;
struct Ray {vec3 o; vec3 d;};
struct RayTraceAuxiliary {vec3 albedo; vec3 normal; bool isBlank;};
int volumeCount;
mat4 volumeWorldToLocal[2];
vec4 volumeParams[2], volumeColorAnisotropy[2], volumeNoiseSizeOctaves[2], volumeNoiseOffsetCoverage[2], volumeNoiseParams[2];
float hashedSample(uint tag) { return 0.5; }
float volumeNoiseMask(vec3 p, vec4 size, vec4 offset, float softness, float warp) {
  return p.z < offset.z ? 1.0 : 0.0;
}
struct SurfaceInteraction {
  bool hit; vec3 position; int triangleIndex; int instanceIndex;
  int materialIndex; vec2 uv; vec2 uv1; vec4 vertexColor;
};
struct OpenPbrResolvedMaterial {float alpha; int materialType;};
vec4 query;
void intersectScene(Ray ray, inout SurfaceInteraction si, bool doubleSided, bool coincident) {
  if (query.w == 0.0) query.y = float(si.triangleIndex);
  query.w += 1.0;
  if (doubleSided) query.z += 1.0;
  int layer = ray.o.z > 2.0 ? 0 : 1;
  si = SurfaceInteraction(true, vec3(0, 0, 2.0 - float(layer)), layer, 0, layer, vec2(0), vec2(0), vec4(0));
}
void getMaterial(out OpenPbrResolvedMaterial mat, int index, vec2 uv, vec2 uv1, int instance, vec4 color) {
  mat = OpenPbrResolvedMaterial(0.0, index);
}
bool alphaCoverageMaterial(int materialType, bool fromEye) { return fromEye && materialType == 0; }
vec3 transmissionRayOrigin(vec3 p, vec3 d, vec3 o) { return p + d * 1e-3; }
${createVolumeGlsl(true)}
${createVolumeGuidesGlsl(true)}
${createVolumePrimaryGlsl()}
void main() {
  int i = int(gl_FragCoord.x);
  Ray ray = Ray(vec3(0,0,3), vec3(0,0,-1));
  for (int j = 0; j < 2; j++) {
    volumeWorldToLocal[j] = mat4(1);
    volumeParams[j] = vec4(0);
    volumeNoiseParams[j] = vec4(0);
    volumeNoiseSizeOctaves[j] = vec4(1);
    volumeNoiseOffsetCoverage[j] = vec4(0);
  }
  if (i == 5) {
    query = vec4(0);
    SurfaceInteraction si; OpenPbrResolvedMaterial mat;
    si.triangleIndex = 7;
    volumePrimary(ray, si, mat);
    color = vec4(float(si.materialIndex), query.yzw);
    return;
  }
  if (i == 4) {
    volumeCount = 2;
    volumeParams[0].x = 150.0; volumeColorAnisotropy[0] = vec4(1,0,0,0);
    volumeParams[1].x = 50.0; volumeColorAnisotropy[1] = vec4(0,0,1,0);
    RayTraceAuxiliary aux = RayTraceAuxiliary(vec3(0), vec3(0,0,1), true);
    volumeGuides(ray, 10.0, aux);
    color = vec4(aux.albedo, aux.normal.z);
    return;
  }
  if (i < 2) {
    volumeParams[0].x = 100.0;
    volumeNoiseParams[0].z = 1.0;
    volumeNoiseOffsetCoverage[0].z = i == 1 ? -2.0 : 0.0;
    volumeCount = 1;
    float t = volumeDeltaDistance(ray, 0, volumeInterval(ray, 0, 10.0), 0.5, 0u);
    color = vec4(min(t, 10.0), volumeShadowTransmittance(ray, 10.0), 0, 0);
    return;
  }
  volumeCount = 2;
  volumeParams[1].x = log(2.0) / 2.0;
  volumeColorAnisotropy[1] = vec4(1,0,0,0);
  volumeWorldToLocal[0][3].z = i == 3 ? 0.0 : 3.0;
  volumeParams[0].x = log(2.0);
  volumeColorAnisotropy[0] = vec4(0,0,1,0);
  RayTraceAuxiliary aux = RayTraceAuxiliary(vec3(0), vec3(0,0,1), true);
  volumeGuides(ray, 10.0, aux);
  color = vec4(aux.albedo, aux.normal.z);
}`;

export async function checkVolumeTransport(backend: 'webgpu' | 'webgl') {
  const {maxError} = await checkVolumeNoiseValues(backend);
  const values = await runVolumeShader(backend, 6, backend === 'webgpu' ? wgsl : glsl);
  const expected = [3 + Math.LN2 / 100, 0, 0, 0, 10, 1, 0, 0,
    .5, 0, .375, .125, .875 / 3, 0, .875 * 2 / 3, .125, .75, 0, .25, 0, 1, -1, 0, 2];
  // One residual stratum of positional uncertainty at the hard boundary.
  values.forEach((value, i) => {
    if (!Number.isFinite(value) || Math.abs(value - expected[i]) > (i === 0 ? .05 : 1e-5)) {
      throw Error(`${backend} volume result ${i}: expected ${expected[i]}, got ${value}`);
    }
  });
  return {backend, maxError, values: Array.from(values)};
}
