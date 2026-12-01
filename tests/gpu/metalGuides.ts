// Open metalGuides.html on a real GPU, with ?webgl for WebGL 2.
import {
  Camera, DirectionalLight, Engine, Geometry, GeometryAttribute as Attribute, Mesh, OpenPBRMaterial, Render,
  createSphereGeometry
} from '../../src/main.js';

// A metal sphere inside a closed one-color box, so every reflection direction
// has a known guide.
// With OIDN, the guide of a near-specular metal is blended toward the reflected
// surface's guide, tinted by the metal's F0: w = 1 - smoothstep(0.08, 0.20,
// roughness). Other denoisers pass untinted through mirrors up to 0.02 only.
const size = 3;
type Color = [number, number, number];
const back: Color = [.2, .5, .8];
const walls: {corners: number[][]; normal: number[]}[] = [
  // Behind the camera; a sphere-center reflection returns here.
  {corners: [[-size, -size, size], [size, -size, size], [-size, size, size], [size, size, size]], normal: [0, 0, -1]},
  {corners: [[-size, -size, -size], [-size, size, -size], [size, -size, -size], [size, size, -size]], normal: [0, 0, 1]},
  {corners: [[-size, -size, -size], [-size, -size, size], [-size, size, -size], [-size, size, size]], normal: [1, 0, 0]},
  {corners: [[size, -size, -size], [size, size, -size], [size, -size, size], [size, size, size]], normal: [-1, 0, 0]},
  {corners: [[-size, -size, -size], [size, -size, -size], [-size, -size, size], [size, -size, size]], normal: [0, 1, 0]},
  {corners: [[-size, size, -size], [-size, size, size], [size, size, -size], [size, size, size]], normal: [0, -1, 0]}
];
function quad(corners: number[][], normal: number[]) {
  return new Geometry({
    position: new Attribute(new Float32Array(corners.flat()), 3),
    normal: new Attribute(new Float32Array(Array(4).fill(normal).flat()), 3),
    indices: new Attribute(new Uint32Array([0, 1, 2, 2, 1, 3]), 1)
  });
}
const smoothstep = (a: number, b: number, x: number) => { const t = Math.min(Math.max((x - a) / (b - a), 0), 1); return t * t * (3 - 2 * t); };

const gold: Color = [.95, .72, .38];
const cases = [
  {name: 'mirror', roughness: 0, specularWeight: 1},
  {name: 'mirror half F0', roughness: 0, specularWeight: .5},
  {name: 'w=1 edge', roughness: .08, specularWeight: 1},
  {name: 'w=0.5', roughness: .14, specularWeight: 1},
  {name: 'w=0 edge', roughness: .2, specularWeight: 1},
  {name: 'rough', roughness: .4, specularWeight: 1},
  {name: 'dielectric mirror', roughness: 0, specularWeight: 1, metalness: 0}
];

export async function capture() {
  const canvas = document.createElement('canvas');
  document.body.append(canvas);
  const engine = new Engine({canvas, backend: location.search.includes('webgl') ? 'webgl' : 'webgpu'});
  const width = 8;
  const render = new Render(engine, {width, height: width, bounces: 2, bevel: false});
  // Selects the rule directly: this page checks guides, not OIDN, and WebGL has
  // no OIDN to select the reflected rule otherwise.
  let reflected = false;
  (render as unknown as {_reflectedMetalGuides(): boolean})._reflectedMetalGuides = () => reflected;
  // The central pixels see only the sphere; reflections near the center return
  // to the wall behind the camera.
  const camera = new Camera({projection: 'orthographic', left: -.25, right: .25, bottom: -.25, top: .25});
  camera.position = [0, 0, 2]; camera.lookAt([0, 0, 0], [0, 1, 0]);
  engine.camera = camera;
  const box = walls.map(wall => new Mesh(quad(wall.corners, wall.normal), new OpenPBRMaterial({baseColor: back, doubleSided: true})));
  const light = new DirectionalLight({intensity: 1});
  const failures: string[] = [];
  const results: Record<string, {albedo: number[]; normal: number[]; expectedAlbedo: number[]}> = {};
  try {
    const info = await engine.init();
    for (const rule of ['reflected', 'original'] as const) for (const test of cases) {
      reflected = rule === 'reflected';
      const name = `${rule} ${test.name}`;
      const metalness = test.metalness ?? 1;
      const sphere = new Mesh(createSphereGeometry(), new OpenPBRMaterial({
        baseColor: gold, baseMetalness: metalness, specularRoughness: test.roughness, specularWeight: test.specularWeight
      }));
      engine.scene = {meshes: [...box, sphere], lights: [light], background: [0, 0, 0, 1]};
      engine.update();
      await render.converge({samples: 16, sampleSequenceOffset: 0});
      const albedo = (await render.readPixels('albedo')).data;
      const normal = (await render.readPixels('normal')).data;
      const w = !(metalness > .98) ? 0 : reflected ? 1 - smoothstep(.08, .2, test.roughness) : +(test.roughness <= .02);
      const f0 = reflected ? gold.map(c => c * test.specularWeight) : [1, 1, 1];
      const expectedAlbedo = gold.map((c, i) => (1 - w) * c + w * f0[i] * back[i]);
      // Rough reflections sampled below the horizon end the path and keep the
      // sphere's own guide, so blended cases get a looser tolerance.
      const tolerance = w > 0 && w < 1 ? .03 : 2e-3;
      const center = ((width / 2) * width + width / 2) * 4;
      const a = [...albedo.slice(center, center + 3)];
      // The normal readback stores n * 0.5 + 0.5.
      const n = [...normal.slice(center, center + 3)].map(v => v * 2 - 1);
      results[name] = {albedo: a, normal: n, expectedAlbedo};
      a.forEach((v, i) => { if (!(Math.abs(v - expectedAlbedo[i]) <= tolerance)) failures.push(`${name} albedo[${i}] = ${v}, expected ${expectedAlbedo[i]}`); });
      // Mirrors take the normal of the wall behind the camera; rough metals and
      // dielectrics keep their own, which faces the camera.
      const expectedZ = w >= 1 ? -1 : w <= 0 ? 1 : undefined;
      if (expectedZ !== undefined && !(Math.abs(n[2] - expectedZ) <= .02)) failures.push(`${name} normal.z = ${n[2]}, expected ${expectedZ}`);
      if (!(Math.hypot(...n) > .5)) failures.push(`${name} normal is degenerate: ${n}`);
    }
    return {backend: engine.backend, adapter: info.adapterName, failures, results};
  } finally {
    render.dispose(); engine.dispose(); canvas.remove();
  }
}

const result = document.getElementById('result');
capture().then(
  value => { result!.textContent = JSON.stringify(value, null, 2); (window as unknown as {metalGuideResult: unknown}).metalGuideResult = value; },
  error => { result!.textContent = String(error?.stack ?? error); (window as unknown as {metalGuideResult: unknown}).metalGuideResult = {error: String(error)}; }
);
