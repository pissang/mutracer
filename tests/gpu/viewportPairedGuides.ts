import {Engine, Camera, Mesh, OpenPBRMaterial, Render, createCubeGeometry, createPlaneGeometry} from '../../src/main';
import {TemporalDenoiser, type OIDNTemporalModel} from '../../src/temporal';
import type {TemporalModelGuide, TemporalModelInputs} from '../../src/temporal/interactiveModel';

type Captured = Record<'diffuseAlbedo' | 'specularAlbedo' | 'normal' | 'roughness' | 'depth' | 'motion', number[]>;

async function centerGuide(device: GPUDevice, guide: TemporalModelGuide) {
  const index = (guide.width * (guide.height >> 1) + (guide.width >> 1)) * guide.channels;
  const size = guide.channels * 4;
  const staging = device.createBuffer({size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
  try {
    const encoder = device.createCommandEncoder();
    encoder.copyBufferToBuffer(guide.data, index * 4, staging, 0, size);
    device.queue.submit([encoder.finish()]);
    await staging.mapAsync(GPUMapMode.READ);
    return Array.from(new Float32Array(staging.getMappedRange()));
  } finally { staging.destroy(); }
}

function near(actual: number, expected: number, tolerance: number, description: string) {
  if (!Number.isFinite(actual) || Math.abs(actual - expected) > tolerance) {
    throw new Error(`${description}: expected ${expected}, got ${actual}`);
  }
}

/** Read the actual OIDN 3 GPU buffers and verify that public AOVs retain their first-hit semantics. */
export async function verifyViewportPairedGuides(engine: Engine) {
  const device = engine.device!;
  const geometry = createPlaneGeometry(4, 4, 'vertical');
  const glassMaterial = new OpenPBRMaterial({thinWalled: true, transmissionWeight: 1, specularIor: 1.21, specularRoughness: 0});
  const glass = new Mesh(geometry, glassMaterial);
  const blue = new Mesh(geometry, new OpenPBRMaterial({baseColor: [0, 0, 1], specularWeight: 0, specularRoughness: .8}));
  const red = new Mesh(geometry, new OpenPBRMaterial({baseColor: [1, 0, 0], specularWeight: 0, specularRoughness: .4, doubleSided: true}));
  blue.position = [0, 0, -1]; red.position = [0, 0, 4];
  const camera = new Camera({projection: 'orthographic', left: -1, right: 1, top: 1, bottom: -1});
  camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
  engine.camera = camera;
  engine.scene = {meshes: [glass, blue, red], lights: [], background: [0, 0, 0, 1]};
  engine.update();
  const width = 64, height = 64, center = 4 * (width * (height >> 1) + (width >> 1));
  const render = new Render(engine, {width, height, maxSamples: 1, aovs: ['centerDepth', 'diffuseAlbedo', 'motion']});
  let captured: Captured;
  const model: OIDNTemporalModel = {
    getDevice: () => device, createInstance: () => model, prepareForImage: async () => {},
    async denoise(inputs: TemporalModelInputs) {
      const keys = ['diffuseAlbedo', 'specularAlbedo', 'normal', 'roughness', 'depth', 'motion'] as const;
      captured = Object.fromEntries(await Promise.all(keys.map(async key => [key, await centerGuide(device, inputs[key])]))) as Captured;
    },
    reset() {}, dispose() {}
  };
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model});
  temporal.attach(render);
  try {
    async function frame(index: number, expectedGlassDepth = 3, samples = 1) {
      render.maxSamples = samples;
      engine.update();
      await render.converge({samples, sampleSequenceOffset: index});
      await temporal.denoise(render);
      near((await render.readPixels('centerDepth')).data[center], expectedGlassDepth, .001, 'Public center depth');
      if (render.aovs.includes('diffuseAlbedo')) near((await render.readPixels('diffuseAlbedo')).data[center + 2], 0, .001, 'Public glass diffuse');
      return captured;
    }
    const single = ((1.21 - 1) / (1.21 + 1)) ** 2;
    const fresnel = 2 * single / (1 + single);
    const share = (tint: number) => Math.sqrt(fresnel) / (Math.sqrt(fresnel) + Math.sqrt((1 - fresnel) * tint));
    const verifyPair = (input: Captured, tint: number) => {
      const w = share(tint);
      near(input.diffuseAlbedo[0], w, .015, 'Paired red reflection');
      near(input.diffuseAlbedo[2], 1 - w, .015, 'Paired blue transmission');
      near(input.roughness[0], .4 * w + .8 * (1 - w), .015, 'Paired roughness');
    };
    const first = await frame(0);
    verifyPair(first, 1);
    near(first.depth[0], 4, .001, 'Transmitted depth');
    near(first.motion[2], -4, .001, 'Invalid first-frame transmitted depth delta');
    blue.position = [.125, 0, -1.2];
    const moved = await frame(1);
    near(moved.depth[0], 4.2, .001, 'Moved transmitted depth');
    near(moved.motion[0], -4, .005, 'Moved transmitted x');
    near(moved.motion[2], -.2, .001, 'Moved transmitted depth delta');

    glassMaterial.transmissionColor = [.001, .001, .001];
    temporal.reset();
    const reflected = await frame(2);
    verifyPair(reflected, .001);
    near(reflected.depth[0], 7, .001, 'Virtual reflected depth');
    red.position = [.125, 0, 4.2];
    const reflectedMoved = await frame(3);
    near(reflectedMoved.depth[0], 7.2, .001, 'Moved virtual reflected depth');
    near(reflectedMoved.motion[0], -4, .005, 'Moved virtual reflected x');
    near(reflectedMoved.motion[2], -.2, .001, 'Moved virtual reflected depth delta');
    glass.position = [0, 0, .1];
    const movedPane = await frame(4, 2.9);
    near(movedPane.depth[0], 7, .001, 'Virtual depth after moving the reflector');
    near(movedPane.motion[2], .2, .001, 'Virtual depth delta after moving the reflector');

    glassMaterial.specularIor = 1;
    glassMaterial.transmissionColor = [1, 1, 1];
    render.aovs = ['centerDepth', 'diffuseColor'];
    temporal.reset();
    const clear = await frame(5, 2.9);
    near(clear.diffuseAlbedo[2], 1, .015, 'Null boundary guide');
    near(clear.depth[0], 4.2, .001, 'Null boundary depth');
    near((await render.readPixels('diffuseColor')).data[center + 3], 0, .001, 'Public diffuseColor glass validity');
    glassMaterial.specularIor = 1.21;
    glassMaterial.specularRoughness = .019;
    const inner = new Mesh(geometry, new OpenPBRMaterial({
      thinWalled: true, transmissionWeight: 1, specularIor: 1.5, specularRoughness: 0
    }));
    inner.position = [0, 0, -.5];
    engine.scene = {meshes: [glass, inner, blue, red], lights: [], background: [0, 0, 0, 1]};
    temporal.reset();
    await frame(6, 2.9);
    const stacked = await frame(7, 2.9);
    verifyPair(stacked, 1);
    near(stacked.depth[0], 4.2, .001, 'Stacked transmission');
    for (const component of stacked.motion) near(component, 0, .001, 'Stationary sheet motion');
    engine.scene = {meshes: [glass, blue, red], lights: [], background: [0, 0, 0, 1]};
    for (const [index, reason] of ['rough', 'solid', 'water', 'random'].entries()) {
      glassMaterial.specularRoughness = reason === 'rough' ? .3 : .001;
      glassMaterial.thinWalled = reason === 'rough';
      if (reason === 'water' || reason === 'random') {
        glassMaterial.specularIor = 1.333;
        glassMaterial.specularRoughness = .012;
      }
      render.samplingPattern = reason === 'random' ? 'random' : 'sobol';
      const entry = await frame(8 + index, 2.9, index < 2 ? 1 : 4);
      const depth = reason === 'rough' ? 2.9 : 2.9 + 1.3 / glassMaterial.specularIor;
      near(entry.depth[0], depth, .001, reason + ' apparent depth');
      // Pure diffuse receivers make the two albedo representations comparable.
      const albedo = (await render.readPixels('albedo')).data;
      const normal = (await render.readPixels('normal')).data;
      for (let c = 0; c < 3; c++) {
        near(entry.diffuseAlbedo[c], albedo[center + c], .002, reason + ' spatial albedo');
        near(entry.normal[c], normal[center + c] * 2 - 1, .002, reason + ' spatial normal');
      }
      if (!(entry.diffuseAlbedo[0] > .05 && entry.diffuseAlbedo[2] > .5)) throw Error(reason + ' missing guide branch');
      near(entry.roughness[0], .4 * albedo[center] + .8 * albedo[center + 2], .002, reason + ' paired roughness');
    }
    // A moving underwater receiver keeps lateral motion, but a depth change
    // at normal incidence is reduced by the index of refraction.
    blue.position = [.25, 0, -1.4];
    const underwater = await frame(12, 2.9);
    near(underwater.motion[0], -4, .005, 'Underwater receiver motion');
    near(underwater.motion[2], -.2 / 1.333, .001, 'Refracted depth delta');
    near(underwater.depth[0], 2.9 + 1.5 / 1.333, .001, 'Refracted depth');

    // A near floor has little parallax. The reflection has a smaller
    // material share, but requires the larger displacement correction.
    blue.position = [0, 0, 0];
    for (const [i, pattern] of (['random', 'sobol'] as const).entries()) {
      render.samplingPattern = pattern;
      const pool = await frame(13 + i * 2, 2.9);
      near(pool.depth[0], 7, .001, pattern + ' solid reflected depth');
      red.position = [.25 + i * .125, 0, 4.2];
      const shifted = await frame(14 + i * 2, 2.9);
      near(shifted.motion[0], -4, .005, pattern + ' solid reflected motion');
      near(shifted.motion[2], 0, .001, pattern + ' solid reflected depth delta');
    }

    // A parallel slab changes apparent depth only over its own thickness.
    const slab = new Mesh(createCubeGeometry(), glassMaterial);
    blue.position = [0, 0, -1.4];
    engine.scene = {meshes: [slab, blue, red], lights: [], background: [0, 0, 0, 1]};
    const through = await frame(17, 2.5);
    near(through.depth[0], 3.4 + 1 / 1.333, .001, 'Parallel slab depth');
    blue.position = [.125, 0, -1.6];
    const throughMoved = await frame(18, 2.5);
    near(throughMoved.motion[0], -4, .005, 'Receiver behind a slab');
    near(throughMoved.motion[2], -.2, .001, 'Receiver motion beyond slab');

    engine.scene = {meshes: [glass, blue, red], lights: [], background: [0, 0, 0, 1]};
    glassMaterial.thinWalled = true;
    glassMaterial.coatWeight = .5;
    const coated = await frame(19, 2.9);
    near(coated.depth[0], 2.9, .001, 'Coated entry depth');
    near(coated.diffuseAlbedo[2], (await render.readPixels('albedo')).data[center + 2], .002, 'Coated sampled branch');
    glassMaterial.transmissionWeight = 0;
    glassMaterial.baseColor = [0, 1, 0];
    const opaque = await frame(20, 2.9);
    near(opaque.diffuseAlbedo[2], 0, .001, 'No stale guide after switching to opaque');
    if (!(opaque.diffuseAlbedo[1] > .5)) throw Error('Missing first-hit material');
    glassMaterial.coatWeight = 0;
    glassMaterial.transmissionWeight = 1;
    glassMaterial.thinWalled = false;
    glassMaterial.specularRoughness = .001;
    const perspective = new Camera({projection: 'perspective', fov: 90, aspect: 1});
    perspective.position = [0, 0, 3]; perspective.lookAt([0, 0, 0]);
    engine.camera = perspective;
    await frame(21, 2.9);
    perspective.position = [.5, 0, 3];
    const translated = await frame(22, 2.9);
    const apparent = 2.9 + 1.7 / 1.333;
    near(translated.depth[0], apparent, .002, 'Perspective refracted depth');
    near(translated.motion[0], 32 * .5 / apparent, .03, 'Refracted camera parallax');
    const stationary = await frame(23, 2.9);
    for (const component of stationary.motion) near(component, 0, .001, 'Stationary solid motion');
    glass.position = [0, 0, .3];
    const movedInterface = await frame(24, 2.7);
    near(movedInterface.motion[2], .2 * (1 - 1 / 1.333), .002, 'Moving refractive interface');

    // A tilted orthographic view has the same incident angle at every pixel.
    engine.camera = camera;
    camera.position = [1.35, 0, 3]; camera.lookAt([0, 0, .3]);
    const angle = Math.atan(.5);
    const entry = 2.7 / Math.cos(angle) - Math.tan(angle) / width;
    const oblique = await frame(25, entry);
    const transmittedAngle = Math.asin(Math.sin(angle) / 1.333);
    near(oblique.depth[0], entry + 1.9 / (1.333 * Math.cos(transmittedAngle)), .001, 'Oblique refraction');
    return {stacked, transmitted: moved, reflected: reflectedMoved, movedPane, clear, underwater, through, translated};
  } finally { temporal.dispose(); render.dispose(); }
}
