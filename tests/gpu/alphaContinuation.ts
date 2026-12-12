// Open alphaContinuation.html on a real GPU, with ?webgl for WebGL 2.
import {
  AmbientLight, Camera, Engine, Mesh, OpenPBRMaterial, RectLight, Render, createPlaneGeometry,
  type OpenPBRMaterialParams
} from '../../src/main.js';

// A mirror sends every camera ray into a reflected segment that crosses a
// zero-opacity sheet. Emitters behind the sheet must be traced through it, so a
// wall behind the sheet blocks them and the sheet itself does not consume a bounce.
const mirror: OpenPBRMaterialParams = {baseMetalness: 1, specularRoughness: 0, baseColor: [1, 1, 1], doubleSided: true};
const zero: OpenPBRMaterialParams = {alphaMode: 'blend', opacity: 0, doubleSided: true};
const black: OpenPBRMaterialParams = {specularWeight: 0, baseColor: [0, 0, 0], doubleSided: true};
const catcher: OpenPBRMaterialParams = {alphaMode: 'blend', opacity: .5, shadowCatcher: true, doubleSided: true};
const glowing: OpenPBRMaterialParams = {alphaMode: 'blend', opacity: .5, baseColor: [0, 0, 0], specularWeight: 0, emissionLuminance: 2, doubleSided: true};
const white: OpenPBRMaterialParams = {specularWeight: 0, baseColor: [1, 1, 1], doubleSided: true};
const emitter: OpenPBRMaterialParams = {baseColor: [0, 0, 0], specularWeight: 0, emissionLuminance: 1};

type Panel = [x: number, z: number, nx: number, nz: number, material: OpenPBRMaterialParams];
// `expected` is a mean red value or the name of an earlier case to match.
interface Case { panels: Panel[]; bounces: number; light: 'ambient' | 'rect' | 'none'; expected: number | string; tolerance: number; background?: number; nearLight?: boolean; offset?: number }

// Panels stand on the Y axis; [nx, nz] is the facing direction.
const facing = (z: number, material: OpenPBRMaterialParams): Panel => [0, z, 0, 1, material];
// Three mirrors fold the camera ray so the third bounce leaves along +X.
const fold: Panel[] = [[0, 0, 1, 1, mirror], [3, 0, -1, 1, mirror], [3, 3, 1, -1, mirror]];
const cases: Record<string, Case> = {
  'two lights across sheet': {panels: [facing(0, mirror), facing(8, zero)], bounces: 2, nearLight: true, light: 'rect', expected: 2, tolerance: .01},
  'light and sky across sheet': {panels: [facing(0, mirror), facing(8, zero)], bounces: 2, nearLight: true, light: 'ambient', expected: 2, tolerance: .01},
  // Covered samples stop after the near light. Only uncovered samples reach
  // the far light, and the glowing sheet itself contributes nothing.
  'two lights across half coverage': {panels: [facing(0, mirror), [0, 8, 0, -1, glowing]], bounces: 2, nearLight: true, light: 'rect', expected: 1.5, tolerance: .06},
  'light before a hidden emitter': {panels: [facing(0, mirror), facing(7, zero), [0, 8, 0, -1, emitter]], bounces: 2, nearLight: true, light: 'rect', expected: 1, tolerance: .01},
  'thin gap before wall': {panels: [facing(0, mirror), facing(8.999991, zero), facing(8.999993, zero), facing(8.999996, black)], bounces: 2, light: 'rect', expected: 0, tolerance: .01},
  'thin gap before emitter': {panels: [facing(0, mirror), facing(8.999994, zero), facing(8.999997, zero), [0, 9, 0, -1, emitter]], bounces: 2, light: 'none', expected: 1, tolerance: .01},
  'translated thin gap before wall': {panels: [facing(0, mirror), facing(8.994140625, zero), facing(8.99609375, zero), facing(8.998046875, black)], offset: 8192, bounces: 2, light: 'rect', expected: 0, tolerance: .01},
  'coplanar sheets and wall': {panels: [facing(0, mirror), facing(8, zero), facing(8, zero), facing(8, black)], bounces: 2, light: 'rect', expected: 0, tolerance: .01},
  'env through sheet': {panels: [facing(0, mirror), facing(4, zero)], bounces: 2, light: 'ambient', expected: 1, tolerance: .01},
  'env behind wall': {panels: [facing(0, mirror), facing(4, zero), facing(8, black)], bounces: 2, light: 'ambient', expected: 0, tolerance: .01},
  'rect light behind wall': {panels: [facing(0, mirror), facing(4, zero), facing(8, black)], bounces: 2, light: 'rect', expected: 0, tolerance: .01},
  'last bounce through sheet': {panels: [...fold, [6, 3, -1, 0, zero]], bounces: 2, light: 'ambient', expected: 1, tolerance: .01},
  'last bounce behind wall': {panels: [...fold, [6, 3, -1, 0, zero], [8, 3, -1, 0, black]], bounces: 2, light: 'ambient', expected: 0, tolerance: .01},
  // A secondary ray sees the light through the catcher's uncovered half and
  // the black background over the covered half.
  'rect light behind catcher': {panels: [facing(0, mirror), facing(4, catcher)], bounces: 2, light: 'rect', expected: .5, tolerance: .06},
  // A reflected half-covered emitter over the environment matches the same
  // sheet seen directly over an equal background: each covers with weight alpha.
  'glowing sheet': {panels: [facing(0, glowing)], bounces: 2, light: 'ambient', expected: 0, tolerance: Infinity, background: 1},
  'reflected glowing sheet': {panels: [facing(0, mirror), [0, 4, 0, -1, glowing]], bounces: 2, light: 'ambient', expected: 'glowing sheet', tolerance: .03, background: 1},
  // A sheet next to or in the plane of the light must not hide it.
  'rect light, sheet at light': {panels: [facing(0, mirror), facing(8.9999, zero)], bounces: 2, light: 'rect', expected: 1, tolerance: .01},
  'rect light, sheet in light plane': {panels: [facing(0, mirror), facing(9, zero)], bounces: 2, light: 'rect', expected: 1, tolerance: .01},
  // Moving a sheet between a diffuse receiver and an emitter must not change
  // the MIS-weighted direct light: emitter densities keep the scattering origin.
  'diffuse rect light': {panels: [facing(0, white)], bounces: 3, light: 'rect', expected: 0, tolerance: Infinity},
  'diffuse rect light through sheet': {panels: [facing(0, white), facing(8, zero)], bounces: 3, light: 'rect', expected: 'diffuse rect light', tolerance: .01},
  'diffuse rect light, sheet at light': {panels: [facing(0, white), facing(8.9999, zero)], bounces: 3, light: 'rect', expected: 'diffuse rect light', tolerance: .01},
  'diffuse emitter': {panels: [facing(0, white), [0, 9, 0, -1, emitter]], bounces: 3, light: 'none', expected: 0, tolerance: Infinity},
  'diffuse emitter through sheet': {panels: [facing(0, white), [0, 9, 0, -1, emitter], facing(8, zero)], bounces: 3, light: 'none', expected: 'diffuse emitter', tolerance: .01}
};

export async function capture() {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const engine = new Engine({canvas, backend: location.search.includes('webgl') ? 'webgl' : 'webgpu'});
  const camera = new Camera({projection: 'orthographic', left: -.45, right: .45, top: .45, bottom: -.45, near: .1, far: 100});
  engine.camera = camera;
  const rect = new RectLight({size: [12, 12], intensity: 1});
  const near = new RectLight({size: [12, 12], intensity: 1});
  const plane = createPlaneGeometry();
  const failures: string[] = [];
  const values: Record<string, number> = {};
  try {
    const info = await engine.init();
    for (const [name, test] of Object.entries(cases)) {
      const offset = test.offset ?? 0;
      camera.position = [0, 0, offset + 3]; camera.lookAt([0, 0, offset]);
      rect.position = [0, 0, offset + 9]; rect.lookAt([0, 0, offset]);
      near.position = [0, 0, offset + 6]; near.lookAt([0, 0, offset]);
      const meshes = test.panels.map(([x, z, nx, nz, material]) => {
        const mesh = new Mesh(plane, new OpenPBRMaterial(material));
        const a = 2.6 / Math.hypot(nx, nz);
        mesh.transform = [nz * a, 0, -nx * a, 0, nx * a, 0, nz * a, 0, 0, -2.6, 0, 0, x, 0, offset + z, 1];
        return mesh;
      });
      const background = test.background ?? 0;
      const lights = test.light === 'none' ? [] : [test.light === 'rect' ? rect : new AmbientLight()];
      if (test.nearLight) lights.push(near);
      engine.scene = {meshes, lights, background: [background, background, background, 1]};
      engine.update();
      const render = new Render(engine, {width: 12, height: 12, bounces: test.bounces, maxSamples: 32, clamping: 0});
      try {
        await render.converge({samples: 32, sampleSequenceOffset: 17});
        const hdr = (await render.readPixels('hdr')).data;
        let sum = 0;
        for (let i = 0; i < hdr.length; i += 4) sum += hdr[i];
        const value = values[name] = sum * 4 / hdr.length;
        const expected = typeof test.expected === 'string' ? values[test.expected] : test.expected;
        if (!(Math.abs(value - expected) <= test.tolerance)) failures.push(`${name}: ${value}, expected ${expected}`);
      } finally {
        render.dispose();
      }
    }
    return {backend: engine.backend, adapter: info.adapterName, values, failures};
  } finally {
    engine.dispose(); canvas.remove();
  }
}

const result = document.getElementById('result');
capture().then(
  value => { result!.textContent = JSON.stringify(value, null, 2); (window as unknown as {alphaContinuationResult: unknown}).alphaContinuationResult = value; },
  error => { result!.textContent = String(error?.stack ?? error); (window as unknown as {alphaContinuationResult: unknown}).alphaContinuationResult = {error: String(error)}; }
);
