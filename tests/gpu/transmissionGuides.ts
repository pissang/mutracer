import {checkTransparentShadows} from './transparentShadows.js';
import {DEFAULT_BEVEL_SAMPLES} from '../../src/renderer/renderingLimits.js';
import {getOpenPbrEnergyLutData, OPENPBR_DIELECTRIC_ENERGY_LUT_ROW} from '../../src/renderer/openPbrEnergyLut.js';
import {referenceSample} from '../unit/sobolReference.js';
import {BuiltinTemporalDenoiser} from '../../src/temporal/builtin.js';
import {mat4} from 'gl-matrix';
import {
  Camera, Engine, Geometry, GeometryAttribute, Mesh, OpenPBRMaterial, Render, SphereLight, createCubeGeometry, createPlaneGeometry
} from '../../src/main.js';

const size = 16;
const samples = 64;
const color = [.2, .5, .8] as const;
// A near-mirror dark metal ends most beauty paths by Russian roulette before
// the reflected guide resolves; the guide must keep the metal's tint.
const darkMetal = [.06, .03, .02] as const;
const plane = createPlaneGeometry(1, 1, 'vertical');
const slab = createCubeGeometry();

const cases = [
  {name: 'thin glass', thin: true, roughness: .04, behind: true, transmitted: true},
  {name: 'solid glass', thin: false, roughness: .04, behind: true, transmitted: true},
  {name: 'rough glass with a close receiver', thin: true, roughness: .2, behind: true, transmitted: true, distance: .2},
  {name: 'rough glass with a distant receiver', thin: true, roughness: .2, behind: true, transmitted: true, distance: 4,
    receiverScale: 3},
  {name: 'rough solid glass', thin: false, roughness: .35, behind: true, transmitted: true, distance: .3},
  {name: 'dark mirror metal behind glass', thin: true, roughness: .04, behind: true, transmitted: true, darkMirror: true},
  {name: 'scattering glass', thin: false, roughness: .04, behind: true, transmitted: false, scattering: true},
  {name: 'background miss', thin: true, roughness: .04, behind: false, transmitted: false},
  // A second visibility contribution or an extra random draw changes the raw
  // lighting even if the two guide directions still reach the right receivers.
  {name: 'lit glass with random sampling', thin: true, roughness: .15, behind: true, transmitted: true,
    distance: .2, lit: true}
];

function centerRGB(data: Float32Array): number[] {
  const rgb = [0, 0, 0];
  for (let y = size / 4; y < size * 3 / 4; y++) {
    for (let x = size / 4; x < size * 3 / 4; x++) {
      const i = (y * size + x) * 4;
      for (let channel = 0; channel < 3; channel++) rgb[channel] += data[i + channel];
    }
  }
  return rgb.map(value => value / (size * size / 4));
}

// At normal incidence with a neutral transmitter both BSDF probabilities
// are known. A thin sheet includes the second interface in its Fresnel term.
function reflectionShare(thin: boolean, ior: number, tint = 1) {
  const f = ((ior - 1) / (ior + 1)) ** 2;
  const p = thin ? 2 * f / (1 + f) : f;
  return Math.sqrt(p) / (Math.sqrt(p) + Math.sqrt((1 - p) * tint));
}

const oidnOptions = {type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'} as const;

// A coplanar off-camera pane selects the transmission kernel without
// intersecting any camera, continuation or visibility ray on the receiver.
async function checkSobolStream(engine: Engine, render: Render, failures: string[]) {
  const receiver = new Mesh(plane, new OpenPBRMaterial({baseColor: [...color]}));
  const pane = new Mesh(plane, new OpenPBRMaterial({transmissionWeight: 1}));
  pane.position = [4, 0, 0];
  const light = new SphereLight({intensity: 20, radius: .75});
  light.position = [1, 2, 3];
  const sample = async (meshes: Mesh[]) => {
    engine.scene = {meshes, lights: [light], background: [0, 0, 0, 1]};
    engine.update();
    await render.converge({samples: 4, sampleSequenceOffset: 31});
    return (await render.readPixels('hdr')).data.slice();
  };
  const reference = await sample([receiver]);
  const paired = await sample([receiver, pane]);
  if (!reference.some((value, i) => i % 4 !== 3 && value > 0) ||
      !paired.every((value, i) => value === reference[i])) {
    failures.push('The transmission kernel did not preserve the lit receiver Sobol samples');
  }
}

// At normal incidence on white solid glass the three sampling intervals
// have lengths proportional to Fresnel, directional loss and 1 - Fresnel.
// The first two rows straddle the first nonzero loss. The last exercises
// actual multiple-scattering draws, including transmission events.
async function checkRoughPairs(engine: Engine, render: Render, cards: Mesh[], failures: string[]) {
  const lut = getOpenPbrEnergyLutData();
  const f = .04;
  const lobeDim = 3 + DEFAULT_BEVEL_SAMPLES + 2; // Camera, bevel, BSDF_LOBE.
  for (const row of [6, 7, 31]) {
    const pane = new Mesh(plane, new OpenPBRMaterial({
      transmissionWeight: 1, specularIor: 1.5, specularRoughness: row / 31, thinWalled: false
    }));
    engine.scene = {meshes: [pane, ...cards], lights: [], background: [0, 0, 0, 1]};
    engine.update();
    await render.converge({samples: 1, sampleSequenceOffset: 0});
    const a = (await render.readPixels('albedo')).data;
    // IOR 1.5 is slice 21. The last column is cos(theta) = 1.
    const loss = lut[32 * (OPENPBR_DIELECTRIC_ENERGY_LUT_ROW + 21 * 32 + row) + 31];
    const w = Math.sqrt(f) / (Math.sqrt(f) + Math.sqrt(1 - f + loss));
    let paired = 0, multiple = 0, invalid = 0;
    for (let i = 0; i < size * size; i++) {
      const y = size - 1 - Math.floor(i / size); // readPixels starts at the top.
      const draw = referenceSample('sobol', i % size, y, size, 0, lobeDim, 0, 0)[0];
      const r = a[4 * i], g = a[4 * i + 1], b = a[4 * i + 2];
      if (draw >= f / (1 + loss) && draw < (f + loss) / (1 + loss)) {
        multiple++;
        const card = g === 0 && ((r === 1 && b === 0) || (r === 0 && b === 1));
        if (!card && !(r === 1 && g === 1 && b === 1)) invalid++;
      } else if (Math.abs(r - w) < .001 && g === 0 && Math.abs(b - (1 - w)) < .001) paired++;
    }
    // Broad GGX reflections can fall below the horizon or miss a card.
    if (invalid || (row === 31 && !multiple) || paired < size * size * (row === 31 ? .3 : .95)) {
      failures.push(`roughness row ${row}: ${paired} pairs, ${invalid}/${multiple} invalid multiple-scattering guides`);
    }
  }
}

// Both child boxes cover the camera. Rays above the diagonal miss all
// the near triangles and must resume traversal to reach the far card.
function layeredReceiver(material: OpenPBRMaterial) {
  const positions: number[] = [];
  for (let i = 1; i <= 32; i++) {
    positions.push(-1, -1, -i, 1, -1, -i, -1, 1, -i);
  }
  positions.push(-1, 1, -32, 1, -1, -32, 1, 1, -32);
  return new Mesh(new Geometry({position: new GeometryAttribute(new Float32Array(positions), 3)}), material);
}

// An emissive card behind the camera provides a known reflection at normal
// incidence. The tilted normal distinguishes the two surfaces independently
// of tint, including when the beauty draw selects the diffuse lobe.
async function checkOpaqueReflections(engine: Engine, render: Render, failures: string[]) {
  const card = new Mesh(plane, new OpenPBRMaterial({
    baseColor: [...color], doubleSided: true, specularRoughness: .6,
    emissionColor: [...color], emissionLuminance: 1
  }));
  mat4.fromYRotation(card.transform, Math.PI * 5 / 6);
  mat4.scale(card.transform, card.transform, [64, 64, 1]);
  card.position = [0, 0, 3];
  const cases = [
    {name: 'black dielectric', base: 0, roughness: .05, tint: .04},
    {name: 'mixed metal', base: 0, roughness: .05, metalness: .5, tint: .02},
    {name: 'partly rough dielectric', base: 0, roughness: .2, partial: true},
    {name: 'rough dielectric', base: .002, roughness: .45},
    {name: 'diffuse dominant', base: .5, roughness: .05},
    {name: 'no specular', base: .002, roughness: .05, specular: 0},
    {name: 'partial reflection', base: .01, roughness: .05, partial: true}
  ];
  const capture = async () => {
    await render.converge({samples: 16, sampleSequenceOffset: 17});
    return {
      hdr: (await render.readPixels('hdr')).data,
      albedo: centerRGB((await render.readPixels('albedo')).data),
      normal: centerRGB((await render.readPixels('normal')).data)
    };
  };
  for (const test of cases) {
    const surface = new Mesh(plane, new OpenPBRMaterial({
      baseColor: [test.base, test.base, test.base], specularRoughness: test.roughness,
      baseMetalness: test.metalness ?? 0, specularWeight: test.specular ?? 1
    }));
    engine.scene = {meshes: [surface, card], lights: []};
    engine.update();
    await render.setDenoiser(null);
    const original = await capture();
    const tolerance = .001;
    if (original.albedo.some(v => !(Math.abs(v - test.base) < tolerance))) {
      failures.push(test.name + ': unexpected unfiltered surface guide ' + original.albedo);
    }
    if (engine.backend !== 'webgpu') continue;
    await render.setDenoiser(oidnOptions);
    const guided = await capture();
    if (test.tint !== undefined && !guided.hdr.some((v, i) => i % 4 !== 3 && v > 0)) {
      failures.push(test.name + ': expected reflected radiance');
    }
    if (!guided.hdr.every((v, i) => v === original.hdr[i])) failures.push(test.name + ': changed raw HDR');
    const x = guided.normal[0] * 2 - 1;
    if (test.partial) {
      if (!(guided.albedo[2] > test.base + .005 && guided.albedo[2] < .04 * color[2] - .002)) {
        failures.push(test.name + ': expected a blend, got ' + guided.albedo);
      }
    } else if (guided.albedo.some((v, i) => !(Math.abs(v - (test.tint === undefined ? test.base : test.tint * color[i])) < .001))
        || !(Math.abs(x - (test.tint === undefined ? 0 : .5)) < .02)) {
      failures.push(test.name + ': unexpected guides ' + guided.albedo + ' / ' + guided.normal);
    }
  }
}

async function checkPairs(engine: Engine, failures: string[]) {
  const render = new Render(engine, {width: size, height: size, maxSamples: 1, bounces: 6, bevel: false});
  const temporal = new BuiltinTemporalDenoiser(engine, {spatial: oidnOptions});
  const card = (z: number, material: OpenPBRMaterial) => {
    const mesh = new Mesh(plane, material);
    mesh.position = [0, 0, z];
    return mesh;
  };
  const red = card(8, new OpenPBRMaterial({baseColor: [1, 0, 0], doubleSided: true}));
  const blue = card(-1, new OpenPBRMaterial({baseColor: [0, 0, 1], emissionColor: [0, 0, 1], emissionLuminance: 1}));
  const catcher = card(3, new OpenPBRMaterial({shadowCatcher: true, doubleSided: true}));
  const cutout = card(4, new OpenPBRMaterial({alphaMode: 'mask', opacity: 0, alphaCutoff: .5, doubleSided: true}));
  // Index-matched boundaries consume guide depth without changing direction.
  const layers = Array.from({length: 5}, (_, i) => card(3 + i, new OpenPBRMaterial({
    transmissionWeight: 1, specularIor: 1, specularRoughness: 0, doubleSided: true
  })));
  const tests = [
    {name: 'thin pair', thin: true},
    {name: 'overlapping thin sheets', thin: true, stacked: true},
    {name: 'overlapping thin sheets with random sampling', thin: true, stacked: true, random: true},
    {name: 'partial metal blend at the guide limit', thin: true, partial: true, layers: 4},
    {name: 'reflection through a masked surface', thin: true, masked: true},
    {name: 'solid entrance', thin: false},
    {name: 'deferred receiver behind glass', thin: true, layered: true},
    {name: 'tinted thin pair', thin: true, tint: .25},
    // F = 1/13 for this sheet. Equal sampled weights cancel the opposing card normals.
    {name: 'degenerate normal', thin: true, tint: 1 / 12, fallback: true},
    {name: 'one lobe', thin: false, matched: true},
    {name: 'receiver at fifth hop', thin: true, layers: 4},
    {name: 'miss at fifth hop', thin: true, layers: 4, miss: true},
    {name: 'unresolved fifth hop', thin: true, layers: 5, fallback: true},
    {name: 'unsupported reflection', thin: true, catcher: true, fallback: true},
    {name: 'offline pair through a second pane', thin: true, offline: true, stacked: true}
  ];
  try {
    // Cover oblique reflections from the rough pane.
    for (const mesh of [red, blue]) mesh.transform[0] = mesh.transform[5] = 128;
    await render.setDenoiser(oidnOptions);
    await checkRoughPairs(engine, render, [red, blue], failures);
    for (const test of tests) {
      const glass = card(0, new OpenPBRMaterial({
        transmissionWeight: 1, specularIor: test.matched ? 1 : 1.5, specularRoughness: .001,
        thinWalled: test.thin, transmissionColor: test.tint ? [test.tint, test.tint, test.tint] : [1, 1, 1]
      }));
      const inner = card(-.5, new OpenPBRMaterial({
        transmissionWeight: 1, thinWalled: true, specularRoughness: .01, specularIor: 1.5, doubleSided: true
      }));
      const partial = card(8, new OpenPBRMaterial({
        baseMetalness: 1, baseColor: [...darkMetal], specularRoughness: .14, doubleSided: true
      }));
      render.samplingPattern = test.random ? 'random' : 'sobol';
      const receiver = test.layered ? layeredReceiver(blue.materials[0]) : blue;
      engine.scene = {meshes: [glass, receiver, ...test.stacked ? [inner] : [], ...test.masked ? [cutout] : [],
        ...test.miss ? [] : [test.catcher ? catcher : test.partial ? partial : red], ...layers.slice(0, test.layers ?? 0)],
        lights: [], background: [0, 0, 0, 1]};
      engine.update();
      let reference: Float32Array | undefined;
      if (test.stacked) {
        await render.setDenoiser(null);
        await render.converge({samples: 1, sampleSequenceOffset: 0});
        reference = (await render.readPixels('hdr')).data.slice();
        if (!test.offline) await render.setDenoiser(oidnOptions);
      }
      if (test.offline) {
        await render.setDenoiser(null);
        temporal.attach(render);
      }
      await render.converge({samples: 1, sampleSequenceOffset: 0});
      const a = (await render.readPixels('albedo')).data;
      if (reference) {
        const hdr = (await render.readPixels('hdr')).data;
        if (!hdr.some((v, i) => i % 4 === 2 && v > 0) || !hdr.every((v, i) => v === reference[i])) {
          failures.push(test.name + ': empty or changed HDR');
        }
      }
      const w = reflectionShare(test.thin, test.matched ? 1 : 1.5, test.tint);
      let invalid = 0, transmitted = 0, reflected = 0;
      for (let i = 0; i < a.length; i += 4) {
        // At one spp an unpaired result is exactly one card or the white
        // fallback. Even a single accidental blend is distinguishable.
        const isBlue = a[i] === 0 && a[i + 1] === 0 && a[i + 2] === 1;
        const isRed = a[i] === 1 && a[i + 1] === 0 && a[i + 2] === 0;
        const white = a[i] === 1 && a[i + 1] === 1 && a[i + 2] === 1;
        // An unfinished partial blend sees white through the metal tint,
        // giving the same color as the metal's own share.
        const paired = test.partial ? darkMetal.every((value, channel) =>
          Math.abs(a[i + channel] - (w * value + (channel === 2 ? 1 - w : 0))) < .001)
          : Math.abs(a[i] - w) < .001 && Math.abs(a[i + 1] - (test.miss ? w : 0)) < .001 &&
          Math.abs(a[i + 2] - (test.miss ? 1 : 1 - w)) < .001;
        if (test.fallback ? !(isBlue || isRed || white) : !paired) invalid++;
        if (isBlue) transmitted++;
        if (isRed || white) reflected++;
      }
      if (invalid || (test.fallback && !(transmitted && reflected))) {
        failures.push(`${test.name}: ${invalid} invalid, ${transmitted} transmitted, ${reflected} reflected or white`);
      }
    }
  } finally {
    temporal.dispose();
    render.dispose();
  }
}

async function capture() {
  const backend = 'webgpu';
  const engine = new Engine({canvas: document.createElement('canvas'), backend});
  const render = new Render(engine, {width: size, height: size, bounces: 6, bevel: false});
  const camera = new Camera({projection: 'orthographic', left: -.25, right: .25, bottom: -.25, top: .25});
  camera.position = [0, 0, 2];
  camera.lookAt([0, 0, 0], [0, 1, 0]);
  engine.camera = camera;
  const receiver = new Mesh(plane, new OpenPBRMaterial({
    baseColor: [...color], specularRoughness: .55, emissionColor: [...color], emissionLuminance: .6
  }));
  const mirror = new Mesh(plane, new OpenPBRMaterial({baseColor: [...darkMetal], baseMetalness: 1, specularRoughness: .1}));
  const light = new SphereLight({intensity: 5, radius: .4});
  light.position = [.9, .2, 1.5];
  const failures: string[] = [];
  const results = [];
  try {
    const info = await engine.init();
    await checkSobolStream(engine, render, failures);
    await checkOpaqueReflections(engine, render, failures);
    for (const test of cases) {
      if (test.lit && backend !== 'webgpu') continue;
      render.samplingPattern = test.lit ? 'random' : 'sobol';
      const receiverScale = test.receiverScale ?? 1;
      const target = test.darkMirror ? mirror : receiver;
      mat4.fromYRotation(target.transform, Math.PI / 6);
      mat4.scale(target.transform, target.transform, [receiverScale, receiverScale, 1]);
      target.position = [0, 0, -(test.distance ?? 1)];
      const glass = new Mesh(test.thin ? plane : slab, new OpenPBRMaterial({
        transmissionWeight: 1, thinWalled: test.thin, specularIor: 1.45, specularRoughness: test.roughness,
        ...test.scattering && {transmissionColor: [.8, .8, .8], transmissionDepth: .1, transmissionScatter: [.5, .5, .5]}
      }));
      if (!test.thin) glass.transform[10] = .15;
      engine.scene = {meshes: test.behind ? [glass, target] : [glass], lights: test.lit ? [light] : [], background: [.1, .1, .1, 1]};
      engine.update();
      const captureGuides = async () => {
        await render.converge({samples, sampleSequenceOffset: 0});
        const hdr = (await render.readPixels('hdr')).data;
        const albedo = centerRGB((await render.readPixels('albedo')).data);
        const normal = centerRGB((await render.readPixels('normal')).data).map(value => value * 2 - 1);
        return {hdr, albedo, normal};
      };
      await render.setDenoiser(null);
      const legacy = await captureGuides();
      if (Math.abs(legacy.albedo[0] - 1) > .005 || Math.abs(legacy.normal[0]) > .01) {
        failures.push(`${test.name}: expected the glass surface guides without OIDN`);
      }

        await render.setDenoiser(oidnOptions);
        const oidn = await captureGuides();
        const receiverColor = test.darkMirror ? darkMetal : color;
        // A reflected miss contributes white and the glass normal. The solid
        // slab also has an exit interface which can reflect back into it.
        const f = ((1.45 - 1) / (1.45 + 1)) ** 2;
        const entry = reflectionShare(test.thin, 1.45);
        const share = !test.transmitted ? 1 : test.thin ? entry : entry + (1 - entry) * f;
        const expectedAlbedo = receiverColor.map(v => v * (1 - share) + share);
        const tolerance = !test.transmitted ? .005 : test.thin ? .015 : .04;
        if (oidn.albedo.some((value, i) => !(Math.abs(value - expectedAlbedo[i]) <= tolerance))) {
          failures.push(`${test.name}: unexpected OIDN albedo ${oidn.albedo}`);
        }
        if (!(Math.abs(oidn.normal[0] - .5 * (1 - share)) <= tolerance)) {
          failures.push(`${test.name}: unexpected OIDN normal ${oidn.normal}`);
        }
        if (!oidn.hdr.every((value, i) => value === legacy.hdr[i])) {
          failures.push(`${test.name}: changing the guide rule changed the raw HDR samples`);
        }
        results.push({name: test.name, albedo: oidn.albedo, normal: oidn.normal});

    }

      await checkPairs(engine, failures);
      await checkTransparentShadows(engine, failures);

    return {backend, adapter: info.adapterName, failures, results};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

const output = document.getElementById('result')!;
capture().then(
  result => { output.textContent = JSON.stringify(result, null, 2); Object.assign(window, {transmissionGuideResult: result}); },
  error => { output.textContent = String(error?.stack ?? error); Object.assign(window, {transmissionGuideResult: {error: output.textContent}}); }
);
