import {Engine, Camera, Mesh, OpenPBRMaterial, Render, createCubeGeometry, createPlaneGeometry, type SceneVolume} from '../../src/main';
import {SPECULAR_GUIDE_ROUGHNESS_RANGE} from '../../src/renderer/denoisingGuidePolicy';
import {TemporalDenoiser, type TemporalSequence, type OIDNTemporalModel} from '../../src/temporal';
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
  const filter = new TemporalDenoiser(engine, {type: 'oidn', model});
  const temporal = filter.begin(render, {warmupFrames: 0});
  try {
    async function frame(index: number, expectedGlassDepth = 3, samples = 1) {
      render.maxSamples = samples;
      engine.update();
      await render.converge({samples, sampleSequenceOffset: index});
      await temporal.push();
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
    // A mirror without any transmissive meshes must follow its virtual
    // receiver, independently of the glass sampling variant.
    camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
    const metal = new OpenPBRMaterial({baseMetalness: 1, baseColor: [.8, .8, .8], specularRoughness: 0});
    const mirror = new Mesh(geometry, metal);
    red.position = [0, 0, 4];
    engine.scene = {meshes: [mirror, red], lights: [], background: [0, 0, 0, 1]};
    temporal.reset();
    const reflectedMetal = await frame(26, 3, 4);
    near(reflectedMetal.depth[0], 7, .001, 'Metal virtual depth');
    const receiverNormal = (await render.readPixels('normal')).data;
    near(reflectedMetal.normal[2], receiverNormal[center + 2] * 2 - 1, .002, 'Shared receiver normal');
    near(reflectedMetal.normal[2], -1, .005, 'Metal receiver world normal');
    near(reflectedMetal.diffuseAlbedo[0], .8, .005, 'Tinted receiver diffuse');
    near(reflectedMetal.specularAlbedo[0], 0, .005, 'Receiver specular');
    near(reflectedMetal.roughness[0], .4, .005, 'Receiver roughness');
    red.position = [.125, 0, 4.2];
    const metalMotion = await frame(27, 3, 4);
    near(metalMotion.motion[0], -4, .005, 'Metal virtual motion');
    near(metalMotion.motion[2], -.2, .001, 'Metal virtual depth delta');
    near((await render.readPixels('diffuseColor')).data[center], 0, .001, 'Public metal diffuse');
    metal.specularRoughness = .12;
    const mixed = await frame(28, 3, 16);
    const mixedAlbedo = (await render.readPixels('albedo')).data;
    near(mixed.diffuseAlbedo[0], mixedAlbedo[center] - mixedAlbedo[center + 1], .002, 'Shared partial reflection tint');
    // The receiver contributes no specular. The local mirror share is
    // independent of whether a rough reflection misses the receiver.
    const [full, zero] = SPECULAR_GUIDE_ROUGHNESS_RANGE;
    const t = (metal.specularRoughness - full) / (zero - full);
    near(mixed.specularAlbedo[1], .8 * t * t * (3 - 2 * t), .002, 'Local mirror reflectance');
    if (mixed.diffuseAlbedo[0] <= 0 || mixed.diffuseAlbedo[0] >= .8) throw Error('Missing partial reflection blend');
    near(mixed.depth[0], 3, .001, 'Broad reflection keeps surface depth');
    metal.specularRoughness = .3;
    const roughMetal = await frame(29);
    near(roughMetal.depth[0], 3, .001, 'Rough metal surface depth');
    near(roughMetal.roughness[0], .3, .001, 'Rough metal surface roughness');
    metal.specularRoughness = 0;
    metal.transmissionWeight = .001;
    const traceTransmission = await frame(30, 3, 4);
    near(traceTransmission.diffuseAlbedo[0], .8, .005, 'Weak transmission keeps the metal receiver');
    near(traceTransmission.depth[0], 7.2, .001, 'Weak transmission keeps virtual depth');
    metal.transmissionWeight = 0;
    metal.thinFilmWeight = 1;
    metal.thinFilmThickness = .41;
    near((await frame(31, 3, 4)).depth[0], 7.2, .001, 'Thin film preserves the reflection plane');
    metal.transmissionDispersionScale = .7;
    const spectral = await frame(32, 3, 4);
    near(spectral.depth[0], 7.2, .001, 'Spectral mirror depth');
    near(spectral.diffuseAlbedo[0], .8, .005, 'Spectral receiver counted once');
    // Source-over evaluates a fully opaque front branch, but the visible
    // surface at the center of this pixel is the blue plane behind it.
    metal.transmissionDispersionScale = 0;
    metal.thinFilmWeight = 0;
    metal.alphaMode = 'blend';
    metal.opacity = .1;
    blue.position = [0, 0, -1];
    render.alphaBlendStrategy = 'deterministic-source-over';
    engine.scene = {meshes: [mirror, blue, red], lights: [], background: [0, 0, 0, 1]};
    temporal.reset();
    const partial = await frame(33, 4, 4);
    near(partial.diffuseAlbedo[2], 1, .005, 'Partial coverage preserves the visible receiver');
    near(partial.depth[0], 4, .001, 'Partial coverage preserves the visible depth');
    metal.alphaMode = 'opaque';
    metal.opacity = 1;
    metal.baseMetalness = .96;
    metal.specularRoughness = .08;
    const dominant = await frame(34, 3, 4);
    near(dominant.depth[0], 7.2, .001, 'Dominant mixed reflection follows the receiver');
    if (!(dominant.diffuseAlbedo[1] > 0 && dominant.diffuseAlbedo[0] > .5)) {
      throw Error('Projected reflection must retain the local diffuse share');
    }
    metal.baseMetalness = .95;
    near((await frame(35, 3, 4)).depth[0], 3, .001, 'Mixed reflection keeps surface motion at the cutoff');
    metal.baseMetalness = 1;
    metal.specularRoughness = .09;
    near((await frame(36, 3, 4)).depth[0], 3, .001, 'Fading metal guide keeps surface depth');
    // Interpolation matches the face near the center even though the
    // reflection rotates across each triangle.
    const curved = createPlaneGeometry(1, 1, 'vertical');
    for (let i = 0; i < 4; i++) curved.normal.array.set([i % 2 ? .1 : -.1, 0, Math.sqrt(.99)], i * 3);
    metal.specularRoughness = .04;
    engine.scene = {meshes: [new Mesh(curved, metal), red], lights: [], background: [0, 0, 0, 1]};
    temporal.reset();
    const rotating = await frame(37, 3, 4);
    near(rotating.depth[0], 3, .001, 'Varying normals keep surface depth');
    near(rotating.diffuseAlbedo[0], .8, .005, 'Varying normals still use the reflected material');
    render.aovs = ['centerDepth', 'motion'];
    await verifyBackgroundMotion(engine, temporal, render, center, frame);
    const depthOfField = await verifyDepthOfField(engine, temporal, render, frame);
    return {reflectedMetal, metalMotion, stacked, transmitted: moved, reflected: reflectedMoved, movedPane, clear, underwater, through, translated, depthOfField};
  } finally { filter.dispose(); render.dispose(); }
}

async function verifyDepthOfField(engine: Engine, temporal: TemporalSequence<'oidn'>, render: Render,
  frame: (index: number, depth: number) => Promise<Captured>) {
  const camera = new Camera({projection: 'perspective', fov: 90});
  camera.focusDistance = 10; camera.metersPerUnit = .005;
  camera.position = [0, 0, 3];
  engine.camera = camera;
  const halves = ([[1, 0, 0], [0, 0, 1]] as [number, number, number][]).map((color, i) => {
    const material = new OpenPBRMaterial({baseColor: color, specularWeight: 0, emissionColor: color, emissionLuminance: 1});
    const mesh = new Mesh(createPlaneGeometry(1, 1, 'vertical'), material);
    mesh.transform[0] = mesh.transform[5] = 20;
    mesh.position = [i === 0 ? -20 : 20, 0, 0];
    return mesh;
  });
  engine.scene = {meshes: halves, lights: [], background: [0, 0, 0, 1]};
  temporal.reset();
  await frame(60, 3);
  const pinhole = (await render.readPixels('hdr')).data;
  camera.fStop = 1;
  const defocused = await frame(61, 3);
  near(defocused.depth[0], 3, .002, 'Defocus retains pinhole center depth');
  near(defocused.motion[0], 0, .005, 'Aperture change keeps static center motion');
  const {data: lens, width, height} = await render.readPixels('hdr');
  let changed = 0;
  for (let y = 0; y < height; y++) for (let x = 0; x < width; x++) {
    if (Math.abs(x - width / 2 + .5) < 3) continue;
    const p = 4 * (y * width + x);
    if ((pinhole[p] > pinhole[p + 2]) !== (lens[p] > lens[p + 2])) changed++;
  }
  if (changed < 20) throw Error(`Expected independent aperture sampling across the colored boundary, got ${changed}`);
  camera.position = [.1, 0, 3];
  const moved = await frame(62, 3);
  near(moved.motion[0], width * .1 / 6, .02, 'Defocused camera motion in input pixels');
  near(moved.motion[1], 0, .01, 'Defocused camera motion Y');
  return {changed, motion: moved.motion};
}

async function verifyBackgroundMotion(engine: Engine, temporal: TemporalSequence<'oidn'>, render: Render,
  center: number, frame: (index: number, depth: number) => Promise<Captured>) {
  const camera = new Camera({projection: 'perspective', fov: 90, aspect: 1});
  engine.camera = camera;
  const plane = new Mesh(createPlaneGeometry(2, 2, 'vertical'), new OpenPBRMaterial());
  plane.position = [10, 0, -4];
  engine.scene = {meshes: [plane], lights: [], background: [1, 1, 1, 1]};
  let index = 38;
  async function miss(projection: 'valid' | 'invalid') {
    const input = await frame(index++, 0);
    near(input.depth[0], 0, 0, 'Background depth');
    if (projection === 'valid') near(input.motion[2], 0, 0, 'Reprojected background stays at infinite depth');
    else if (!(input.motion[2] < 0)) throw Error('Missing background projection must invalidate history');
    const publicMotion = (await render.readPixels('motion')).data;
    for (const value of publicMotion.slice(center, center + 4)) near(value, 0, 0, 'Public background motion');
    return input.motion;
  }
  temporal.reset();
  near((await miss('invalid'))[0], 0, 0, 'First background frame');
  near((await miss('valid'))[0], 0, .001, 'Stationary background ignores jitter');
  camera.lookAt([.125, .0625, -1]);
  const rotated = await miss('valid');
  near(rotated[0], 4, .03, 'Background yaw in input pixels');
  near(rotated[1], -2, .03, 'Top-first background pitch');
  camera.position = [.4, 0, 0];
  const translated = await miss('valid');
  near(translated[0], 0, .001, 'Infinite background has no parallax');
  near(translated[1], 0, .001, 'Background jitter correction');
  camera.lookAt([.4, 0, -1]);
  temporal.reset();
  near((await miss('invalid'))[0], 0, 0, 'Reset discards background motion');

  // A thin layer at z=-4 with half transmission contributes half the
  // parallax of a solid at the same distance. Splitting the extinction
  // across two overlapping media should not change the result.
  const bounds: SceneVolume['bounds'] = {min: [-8, -8, -4.05], max: [8, 8, -3.95]};
  const density = Math.LN2 / .1;
  for (const copies of [1, 2]) {
    engine.scene = {meshes: [plane], lights: [], background: [1, 1, 1, 1],
      volumes: Array.from({length: copies}, () => ({bounds, density: density / copies}))};
    temporal.reset();
    await miss('invalid');
    camera.position = [camera.position[0] + .25, 0, 0];
    near((await miss('valid'))[0], 1, .02, 'Opacity-weighted fog parallax');
  }
  plane.position = [1, 0, -6];
  await frame(index++, 6);
  camera.position = [1.15, 0, 0];
  near((await frame(index++, 6)).motion[0], 32 * .25 / 6, .002, 'Resolved surface retains its motion through fog');

  plane.position = [10, 0, -4];
  camera.lookAt([1.15, 0, 1]);
  near((await miss('invalid'))[0], 0, 0, 'Direction behind the previous camera');
  const ortho = new Camera({projection: 'orthographic'});
  engine.camera = ortho;
  await miss('invalid');
  ortho.lookAt([.1, 0, -1]);
  near((await miss('invalid'))[0], 0, 0, 'Orthographic background has no directional reprojection');
}
