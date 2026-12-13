import {causticFogWgsl} from '../../src/renderer/wgsl/chunks/caustics.wgsl';
import {packVolumes} from '../../src/renderer/volumeData';
import {analyticHitsWgsl} from '../../src/renderer/wgsl/chunks/analyticHits.wgsl';
import {createVolumeFlightWgsl, createVolumeMediumWgsl, createVolumePrimaryWgsl} from '../../src/renderer/wgsl/chunks/volume.wgsl';
import {checkVolumeNoiseValues, runVolumeShader} from './volumeNoise';

// Pass the real packed matrix through to WGSL, including float32 rounding.
function volumeTransform(z: number, end: number) {
  const {data} = packVolumes([{bounds: {min: [-4, -4, z], max: [4, 4, end]}, density: 1}]);
  return `mat4x4f(${Array.from(data.subarray(0, 16), x => x.toPrecision(12)).join(',')})`;
}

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
struct Ray {o: vec3f, d: vec3f, tMin: f32}
struct RayTraceAuxiliary {albedo: vec3f, normal: vec3f, isBlank: bool}
struct VolumeRecord {
  worldToLocal: mat4x4f, colorAnisotropy: vec4f, params: vec4f,
  noiseSizeOctaves: vec4f, noiseOffsetCoverage: vec4f, noiseParams: vec4f
}
struct Scene {lightsCount: i32, volumeCount: i32, volumeRecords: array<VolumeRecord, 2>}
var<private> rtUniform: Scene;
fn hashedSample(tag: u32) -> f32 { return 0.5; }
fn volumeNoiseMask(p: vec3f, size: vec4f, offset: vec4f, softness: f32, warp: f32) -> f32 {
  return select(0.0, 1.0, p.z < offset.z);
}
struct SurfaceInteraction {
  hit: bool, position: vec3f, triangleIndex: i32, instanceIndex: i32,
  materialIndex: i32, uv: vec2f, uv1: vec2f, vertexColor: vec4f,
  rayT: f32, mediumType: i32, volumeSuppressed: bool, spectralChannel: i32
}
struct OpenPbrResolvedMaterial {alpha: f32, materialType: i32}
var<private> query: vec4f;
fn intersectScene(ray: Ray, si: ptr<function, SurfaceInteraction>, depth: i32, doubleSided: bool, refraction: bool, coincident: bool) {
  if (query.w == 0.0) { query.y = f32((*si).triangleIndex); }
  query.w += 1.0;
  if (doubleSided) { query.z += 1.0; }
  let layer = select(1, 0, ray.tMin < 1.0);
  (*si).hit = true; (*si).rayT = 1.0 + f32(layer);
  (*si).materialIndex = layer; (*si).triangleIndex = layer;
}
fn getMaterial(ma: ptr<function, OpenPbrResolvedMaterial>, index: i32, uv: vec2f, uv1: vec2f, instance: i32, color: vec4f) {
  *ma = OpenPbrResolvedMaterial(0.0, index);
}
fn alphaCoverageMaterial(materialType: i32, fromEye: bool) -> bool { return fromEye && materialType == 0; }
fn continueAlpha(ray: Ray, si: SurfaceInteraction) -> Ray { return Ray(ray.o, ray.d, si.rayT); }
// Unit-weight light hits and fixed free-flight quantiles.
struct Path {
  ray: Ray, beta: vec3f, li: vec3f, scatteringPdf: f32, alpha: f32,
  hitLight: bool, fromEye: bool, abort: bool
}
struct Light {z: f32, emission: vec3f, selectionPmf: f32}
struct LightSampleRec {emission: vec3f, pdf: f32}
const analyticLights = array(Light(6, vec3f(1,0,0), .5), Light(9, vec3f(0,1,0), .5));
const SPECTRAL = false;
const BOUNCE_STRIDE = 4u;
fn bounceDim(i: u32) -> u32 { return i; }
fn sample1D(i: u32) -> f32 { return 0.5; }
fn bsdfMISWeight(a: f32, b: f32) -> f32 { return 1.0; }
fn sampling_spectral_rgb_filter(rgb: vec3f, channel: i32) -> vec3f { return rgb; }
fn intersectLight(ray: Ray, light: Light, sample: ptr<function, LightSampleRec>) -> f32 {
  (*sample).emission = light.emission;
  return (light.z - ray.o.z) / ray.d.z;
}
${analyticHitsWgsl(false)}
fn makeRay(o: vec3f, d: vec3f) -> Ray { return Ray(o, d, 0.0); }
${createVolumeMediumWgsl(true)}
${causticFogWgsl}
${createVolumeFlightWgsl(true)}
${createVolumePrimaryWgsl(4)}
@group(0) @binding(0) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let ray = Ray(vec3f(0,0,3), vec3f(0,0,-1), 0.0);
  var v: VolumeRecord;
  v.worldToLocal = mat4x4f(vec4f(1,0,0,0), vec4f(0,1,0,0), vec4f(0,0,1,0), vec4f(0,0,0,1));
  if (id.x == 9u) {
    // A distant source spans both boxes even if the launch disk is
    // inside the first. A finite source and a lens stop at their endpoints.
    v.params.x = log(2.0);
    v.worldToLocal[3].z = 1.0;
    rtUniform.volumeRecords[0] = v;
    v.worldToLocal[3].z = 2.0;
    rtUniform.volumeRecords[1] = v;
    rtUniform.volumeCount = 2;
    let p = vec3f(0.0); let d = vec3f(0,0,1);
    output[id.x] = vec4f(causticFog(p,d,1.0,true,false), causticFog(p,d,1.0,false,false),
      causticFog(p,d,2.0,false,false), causticFog(p,d,2.0,false,true));
    return;
  }
  if (id.x == 6u) {
    // A translated, thin absorber has optical depth one up to the light.
    // Splitting the interval at two sheets must leave its product unchanged.
    v.worldToLocal = ${volumeTransform(8192 + 8.984375, 8192 + 9.03125)};
    v.params.x = 64.0;
    rtUniform.volumeCount = 1; rtUniform.volumeRecords[0] = v;
    var r = Ray(vec3f(0,0,8192), vec3f(0,0,1), 0.0);
    let full = volumeTransmittance(r, 9.0);
    let a = volumeTransmittance(r, 8.98828125);
    r.tMin = 8.98828125;
    let b = volumeTransmittance(r, 8.99609375);
    r.tMin = 8.99609375;
    output[id.x] = vec4f(full, a * b * volumeTransmittance(r, 9.0), a, b);
    return;
  }
  if (id.x >= 7u) {
    // Collision at 7.5 + 2 log(2) sees only red. A new flight starting
    // at the sheet at 8 reaches green and must not count red again.
    v.worldToLocal = ${volumeTransform(7.5, 12)};
    v.params.x = .5;
    rtUniform.volumeCount = 1; rtUniform.volumeRecords[0] = v;
    rtUniform.lightsCount = 2;
    var path: Path; var si: SurfaceInteraction;
    path.beta = vec3f(1);
    path.ray = Ray(vec3f(0), vec3f(0,0,1), select(0.0, 8.0, id.x == 8u));
    let winner = sampleVolumeEvent(&path, &si, id.x == 8u);
    output[id.x] = vec4f(path.li.rg, f32(winner), select(0.0, 1.0, path.abort));
    return;
  }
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
  v.worldToLocal[3].z = select(-3.0, 0.0, id.x == 3u);
  v.params.x *= 2.0;
  v.colorAnisotropy = vec4f(0,0,1,0);
  rtUniform.volumeRecords[0] = v;
  var aux: RayTraceAuxiliary;
  aux.normal.z = 1.0;
  volumeGuides(ray, 10.0, &aux);
  output[id.x] = vec4f(aux.albedo, aux.normal.z);
}`;

export async function checkVolumeTransport() {
  const {maxError} = await checkVolumeNoiseValues();
  const values = await runVolumeShader(10, wgsl);
  const expected = [3 + Math.LN2 / 100, 0, 0, 0, 10, 1, 0, 0,
    .5, 0, .375, .125, .875 / 3, 0, .875 * 2 / 3, .125, .75, 0, .25, 0, 1, -1, 0, 2,
    Math.exp(-1), Math.exp(-1), Math.exp(-.25), Math.exp(-.5), 1, 0, 0, 1, 0, 1, 0, 1, 1/16, .5, .125, 1];
  // One residual stratum of positional uncertainty at the hard boundary.
  values.forEach((value, i) => {
    if (!Number.isFinite(value) || Math.abs(value - expected[i]) > (i === 0 ? .05 : 1e-5)) {
      throw Error(`volume result ${i}: expected ${expected[i]}, got ${value}`);
    }
  });
  return {maxError, values: Array.from(values)};
}
