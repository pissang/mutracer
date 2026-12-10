import {mat4} from 'gl-matrix';
import {
  Camera, Engine, Mesh, OpenPBRMaterial, Render, createCubeGeometry, createPlaneGeometry
} from '../../src/main.js';

const size = 16;
const samples = 64;
const color = [.2, .5, .8] as const;
const plane = createPlaneGeometry(1, 1, 'vertical');
const slab = createCubeGeometry();

const cases = [
  {name: 'thin glass', thin: true, roughness: .04, behind: true, transmitted: true},
  {name: 'solid glass', thin: false, roughness: .04, behind: true, transmitted: true},
  {name: 'rough glass with a close receiver', thin: true, roughness: .2, behind: true, transmitted: true, distance: .2},
  {name: 'rough glass with a distant receiver', thin: true, roughness: .2, behind: true, transmitted: true, distance: 4,
    receiverScale: 3},
  {name: 'rough solid glass', thin: false, roughness: .35, behind: true, transmitted: true, distance: .3},
  {name: 'scattering glass', thin: false, roughness: .04, behind: true, transmitted: false, scattering: true},
  {name: 'background miss', thin: true, roughness: .04, behind: false, transmitted: false}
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

async function capture() {
  const backend = new URLSearchParams(location.search).has('webgl') ? 'webgl' : 'webgpu';
  const engine = new Engine({canvas: document.createElement('canvas'), backend});
  const render = new Render(engine, {width: size, height: size, bounces: 6, bevel: false});
  const camera = new Camera({projection: 'orthographic', left: -.25, right: .25, bottom: -.25, top: .25});
  camera.position = [0, 0, 2];
  camera.lookAt([0, 0, 0], [0, 1, 0]);
  engine.camera = camera;
  const receiver = new Mesh(plane, new OpenPBRMaterial({
    baseColor: [...color], specularRoughness: .55, emissionColor: [...color], emissionLuminance: .6
  }));
  const failures: string[] = [];
  const results = [];
  try {
    const info = await engine.init();
    for (const test of cases) {
      const receiverScale = test.receiverScale ?? 1;
      mat4.fromYRotation(receiver.transform, Math.PI / 6);
      mat4.scale(receiver.transform, receiver.transform, [receiverScale, receiverScale, 1]);
      receiver.position = [0, 0, -(test.distance ?? 1)];
      const glass = new Mesh(test.thin ? plane : slab, new OpenPBRMaterial({
        transmissionWeight: 1, thinWalled: test.thin, specularIor: 1.45, specularRoughness: test.roughness,
        ...test.scattering && {transmissionColor: [.8, .8, .8], transmissionDepth: .1, transmissionScatter: [.5, .5, .5]}
      }));
      if (!test.thin) glass.transform[10] = .15;
      engine.scene = {meshes: test.behind ? [glass, receiver] : [glass], lights: [], background: [.1, .1, .1, 1]};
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
      if (backend === 'webgpu') {
        await render.setDenoiser({type: 'oidn', model: 'standard', weightsBaseUrl: '/oidn/weights/'});
        const oidn = await captureGuides();
        const expectedAlbedo = test.transmitted ? color : [1, 1, 1];
        // Fresnel reflections that leave the scene contribute the glass
        // fallback, so the average stays slightly closer to white.
        const tolerance = test.transmitted ? .12 : .005;
        if (oidn.albedo.some((value, i) => Math.abs(value - expectedAlbedo[i]) > tolerance)) {
          failures.push(`${test.name}: unexpected OIDN albedo ${oidn.albedo}`);
        }
        const expectedNormalX = test.transmitted ? .5 : 0;
        if (Math.abs(oidn.normal[0] - expectedNormalX) > (test.transmitted ? .08 : .01)) {
          failures.push(`${test.name}: unexpected OIDN normal ${oidn.normal}`);
        }
        if (!oidn.hdr.every((value, i) => value === legacy.hdr[i])) {
          failures.push(`${test.name}: changing the guide rule changed the raw HDR samples`);
        }
        if (test.thin && test.roughness === .04 && test.transmitted) {
          // Across this uniform crop, camera jitter leaves the surface pair
          // intact. Changing the beauty sampler exercises a different Fresnel
          // sequence while the dedicated guide uses its own dimensions.
          render.samplingPattern = 'random';
          const random = await captureGuides();
          render.samplingPattern = 'sobol';
          if (random.albedo.some((value, i) => value !== oidn.albedo[i]) ||
              random.normal.some((value, i) => value !== oidn.normal[i])) {
            failures.push(`${test.name}: guide changed with the beauty sampling pattern`);
          }
        }
        results.push({name: test.name, albedo: oidn.albedo, normal: oidn.normal});
      } else {
        results.push({name: test.name, albedo: legacy.albedo, normal: legacy.normal});
      }
    }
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
