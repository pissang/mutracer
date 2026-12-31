import {createVolumeIntegratorWgsl} from '../../src/renderer/wgsl/chunks/volume.wgsl';
import {runVec4Shader} from './runVec4Shader';

// Count actual shade calls in the integrator. A mirror resolves its guides on
// the second hit, while radiance still receives two more contributions. The
// front alpha branch observes the draw count left by the back branch.
const fixture = (lighting: boolean) => /* wgsl */ `
const STANDARD = 0; const UNLIT = 1; const SHADOW_CATCHER = 2;
const INF = 1e30; const HAS_BEVEL = false; const CAMERA_WAVELENGTH = 2u;
struct Ray { d: vec3f }
struct Path { ray: Ray, beta: vec3f, fromEye: bool, alpha: f32, li: vec3f, abort: bool, isNextRefraction: bool, hitLight: bool, volumeScattered: bool }
struct SurfaceInteraction {
  triangleIndex: i32, instanceIndex: i32, materialIndex: i32, uv: vec2f, uv1: vec2f, vertexColor: vec3f,
  hit: bool, normal: vec3f, position: vec3f, rayT: f32, albedoSampled: bool, mediumAnisotropy: f32, mediumType: i32, volumeSuppressed: bool, spectralChannel: i32, wavelength: f32
}
struct OpenPbrResolvedMaterial {
  materialType: i32, alpha: f32, transmissionWeight: f32, subsurfaceWeight: f32, baseColor: vec3f,
  bevel: f32, specularRoughness: f32, baseMetalness: f32, transmissionDispersionScale: f32,
  specularIor: f32, dispersionAbbeNumber: f32
}
struct RayTraceAuxiliary { albedo: vec3f, normal: vec3f, isBlank: bool, isShadowCatcher: bool, shadowCounts: vec2f }
struct Settings { bounces: i32, transmissiveOutputAlphaMin: f32, bevel: i32, dispersionWavelengths: i32, sceneFeatureFlags: u32 }
struct Camera { viewInv: mat4x4f }
var<private> cameraUniform: Camera;
var<private> rtUniform: Settings;
var<private> samplingBounce: u32;
var<private> hashedCounter: u32;
var<private> s0: u32;
var<private> calls: u32;
var<private> SPECTRAL: bool;
fn intersectScene(r: Ray, si: ptr<function, SurfaceInteraction>, d: i32, a: bool, b: bool, c: bool) { (*si).hit = true; }
fn getMaterial(m: ptr<function, OpenPbrResolvedMaterial>, i: i32, a: vec2f, b: vec2f, j: i32, c: vec3f) { (*m).alpha = 1.0; }
fn alphaCoverageMaterial(m: i32, eye: bool) -> bool { return true; }
fn continueAlpha(r: Ray, si: SurfaceInteraction) -> Ray { return r; }
fn getBevelNormal(si: SurfaceInteraction, b: f32) -> vec3f { return si.normal; }
fn resetMetalGuide(aux: ptr<function, RayTraceAuxiliary>) {}
var<private> weight: f32;
fn metalGuideWeight(r: f32, m: f32) -> f32 { return weight; }
fn volumeTransmittance(r: Ray, t: f32) -> f32 { return 0.5; }
fn volumeGuides(r: Ray, t: f32, aux: ptr<function, RayTraceAuxiliary>) {}
fn sample1D(i: u32) -> f32 { return 0.5; }
fn spectrumCameraWavelength(i: u32, s: f32) -> f32 { return 500.0; }
fn sampling_cauchy_ior(w: f32, i: f32, s: f32, a: f32) -> f32 { return i; }
fn sampleShadowCatcher(si: SurfaceInteraction, d: i32, p: ptr<function, Path>) -> vec2f { return vec2f(0); }
const SAMPLING_PATTERN = 0;
struct VolumeLighting { probability: f32, extra: bool }
var<private> conditional: bool;
fn volumeLightBudget() -> u32 { return select(1u, 2u, conditional); }
fn volumeLightSamples(p: f32) -> u32 { return volumeLightBudget(); }
fn volumeLighting(r: Ray, d: f32) -> VolumeLighting { return VolumeLighting(0.5, true); }
fn sampleSceneBackground(r: Ray) -> vec4f { return vec4f(1); }
struct VolumeEvent { index: i32, distance: f32 }
fn sampleVolumeEvent(p: ptr<function, Path>, si: ptr<function, SurfaceInteraction>, b: bool, trace: bool${lighting ? ', draw: VolumeLighting' : ''}) -> VolumeEvent {
  return VolumeEvent(${lighting ? 'select(-1, 0, trace && draw.extra)' : '-1'}, 1.0);
}
fn finishVolumeSegment(p: ptr<function, Path>, si: ptr<function, SurfaceInteraction>, hit: VolumeEvent, surface: bool) {}
fn beginVolumeScatter(p: ptr<function, Path>, si: ptr<function, SurfaceInteraction>, i: i32) {}
fn finishVolumeScatter(p: ptr<function, Path>, d: ptr<function, i32>) {}
fn completeVertex(p: ptr<function, Path>, d: ptr<function, i32>, si: ptr<function, SurfaceInteraction>,
  m: ptr<function, OpenPbrResolvedMaterial>, b: bool) {}
fn shadeVertex(uv: vec2f, p: ptr<function, Path>, d: ptr<function, i32>, si: ptr<function, SurfaceInteraction>,
  m: ptr<function, OpenPbrResolvedMaterial>, aux: ptr<function, RayTraceAuxiliary>, ignored: ptr<function, bool>, exhausted: bool, collision: bool) {
  calls++; hashedCounter++;
  if (collision) { (*p).li += vec3f(2); return; }
  s0 += 2u;
  (*p).li += vec3f(1);
  if (*d == 1) {
    (*si).albedoSampled = true;
    (*aux).albedo = vec3f(f32(calls));
    (*aux).normal = vec3f(0, 1, 0);
  }
  (*p).abort = *d == 3;
}
@group(0) @binding(0) var<storage, read_write> output: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  rtUniform.bounces = 6;
  SPECTRAL = id.x == 2u;
  var aux: RayTraceAuxiliary;
  if (id.x >= 4u) {
    conditional = id.x == 6u;
    weight = select(0.0, 1.0, id.x == 4u);
    let color = integrator(vec2f(0), Ray(), &aux);
    output[id.x] = vec4f(f32(calls), color.r, aux.albedo.r, f32(s0 * 10u + hashedCounter));
    return;
  }
  var si: SurfaceInteraction; si.hit = true;
  var ma: OpenPbrResolvedMaterial; ma.alpha = select(1.0, 0.5, id.x == 3u);
  let result = integrateVolumePath(vec2f(0), Ray(), si, ma, id.x == 0u, &aux);
  output[id.x] = vec4f(f32(calls), result.r, aux.albedo.r, aux.normal.y);
}`;

export async function checkVolumeGuideReplay() {
  for (const [diagnostics, spectral] of [[false, undefined], [true, undefined], [false, false]] as const) {
    const lighting = spectral === false;
    const shader = createVolumeIntegratorWgsl(true, 'analytic', 18, false, {}, '', false, diagnostics, undefined, lighting, true, spectral);
    const values = await runVec4Shader(lighting ? 7 : 6, fixture(lighting) + shader);
    const replay = diagnostics ? 4 : 2;
    const expected = [4, 4, 2, 1, replay, replay, 2, 1, 4, 4, 2, 1, 8, 4, 4, 1,
      // The mirror replays the guide, the rough surface uses the primary fallback.
      // Both keep the four radiance draws in each RNG stream.
      4 + replay, 4, 6, 84, 4, 4, 0, 84];
    // Two conditional draws add 2 * (0.5 / 2) * 2 without advancing the
    // stream or replacing the four ordinary surface vertices.
    if (lighting) expected.push(6, 5, 0, 84);
    values.forEach((value, i) => {
      if (value !== expected[i]) throw Error(`Guide replay ${i}: expected ${expected[i]}, got ${value}`);
    });
  }
}
