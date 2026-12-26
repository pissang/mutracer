import {verifyPreviewVolumeLighting} from './previewVolumeLighting';
import {AmbientLight, Engine, Mesh, OpenPBRMaterial, Render, Texture, createPlaneGeometry} from '../../src/main';
import {TemporalDenoiser, type OIDNTemporalModel} from '../../src/temporal';
import Camera from '../../src/scene/Camera';
import displayOrder from '../fixtures/display-order.json';
import type {DisplayParityTarget} from '../../src/renderer/displayParityDiagnostics';
import {exposureOptions, meterCPU} from '../../src/renderer/exposure';
import {verifyViewportPairedGuides} from './viewportPairedGuides';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export async function runPreviewReconstructionTests() {
  const engine = new Engine({canvas: document.createElement('canvas'), backend: 'webgpu'});
  try {
    const camera = new Camera({projection: 'perspective', fov: 45});
    camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
    engine.camera = camera;
    await engine.init();
    const surface = new Mesh(createPlaneGeometry(1, 1, 'vertical'),
      new OpenPBRMaterial({baseColor: [.7, .4, .2], specularRoughness: .6}));
    surface.transform[0] = .6; surface.transform[5] = .48;
    await verifyReconstructedPreview(engine, surface, new AmbientLight({intensity: 1}));
    await verifyMaterialDetail(engine);
    return {reconstruction: true, pairedGuides: await verifyViewportPairedGuides(engine), volume: await verifyPreviewVolumeLighting(engine)};
  } finally { engine.dispose(); }
}

async function verifyReconstructedPreview(engine: Engine, surface: Mesh, light: AmbientLight) {
  const device = engine.device!, width = 128, height = 96;
  engine.display.setSize(width, height);
  const render = new Render(engine, {resolutionScale: .5, maxSamples: 1});
  const detach = render._attachTemporal(['centerDepth', 'motion'], {jitter: true, viewportGuides: true});
  const catcher = new Mesh(createPlaneGeometry(), new OpenPBRMaterial({shadowCatcher: true}));
  catcher.position = [0, -.3, 0];
  catcher.transform[0] = catcher.transform[10] = 8;
  const texture = device.createTexture({size: {width, height}, format: 'rgba32float',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST});
  const pixels = new Float32Array(width * height * 4);
  for (let i = 0; i < pixels.length; i += 4) {
    const x = i / 4 % width;
    const brightness = x < width / 2 ? .1 : 5;
    pixels.set([.8 * brightness, .2 * brightness, .1 * brightness, x < width / 3 ? 0 : x < width * 2 / 3 ? .5 : 1], i);
  }
  device.queue.writeTexture({texture}, pixels, {bytesPerRow: width * 16}, {width, height});
  try {
    for (const [index, background, hasCatcher] of [
      [0, [0, 0, 0, 0], false], [1, [.13, .22, .36, 1], false], [2, [.13, .22, .36, 1], true]
    ] as const) {
      engine.scene = {meshes: hasCatcher ? [surface, catcher] : [surface], lights: [light], background: [...background]};
      engine.update();
      const deadline = performance.now() + 10000;
      while (render._compileSampling() === 'unavailable') {
        check(performance.now() < deadline, 'Viewport scene did not prepare');
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      const target = render._output as NonNullable<Render['_output']> & DisplayParityTarget;
      const trace: string[] = [];
      target._displayParity().record(trace);
      await render._submitTemporalSamples(1, index);
      check(!trace.length, 'Viewport sample composed before reconstruction');
      engine.display._configure(render);
      target.setReconstructedHDR!(texture);
      if (index === 0) {
        const exposure = {metering: 'average' as const, highlightProtection: 0};
        engine.display.autoExposure = exposure;
        const ev = meterCPU({width, height, data: pixels}, exposureOptions(exposure), undefined, 0);
        const actual = await engine.display.updateExposure(render, 0);
        check(Math.abs(Math.log2(actual / engine.display.toneMappingExposure) - ev) < .01,
          'Automatic exposure did not meter the full reconstructed image before presentation');
        engine.display.autoExposure = undefined;
      }
      check(engine.display.present(render) === render, 'Reconstruction did not present');
      const actual = await target.readPresentation();
      check(actual.width === width && actual.height === height && actual.data.every(Number.isFinite),
        'Reconstruction presentation has incorrect dimensions or invalid pixels');
      const expected = hasCatcher ? displayOrder.temporalPresentation.webgpuReconstructedCatcher
        : displayOrder.temporalPresentation.webgpuReconstructed;
      check(JSON.stringify(trace) === JSON.stringify(expected), `Reconstruction display order changed: ${trace}`);
      if (!hasCatcher) {
        const center = actual.data[(height / 2 * width + width / 2) * 4 + 3];
        check(index ? actual.data[3] === 1 && center === 1 : actual.data[3] === 0 && Math.abs(center - .5) < .003,
          'Reconstruction changed transparent or flat-background coverage');
      }
      target._displayParity().record();
    }
  } finally { detach(); render.dispose(); texture.destroy(); }
}

// A flat model output isolates reconstruction from model weights and noise.
// Changing its intensity must not leave lighting from the previous frame.
async function verifyMaterialDetail(engine: Engine) {
  const device = engine.device!;
  const camera = new Camera({projection: 'orthographic', left: -1, right: 1, top: 1, bottom: -1});
  camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
  const data = new Float32Array(32 * 4);
  for (let x = 0; x < 32; x++) {
    const v = x % 2 ? .6 : .4;
    data.set([v, v, v, 1], x * 4);
  }
  const material = new OpenPBRMaterial({baseColor: [1, 1, 1], map: new Texture({width: 32, height: 1, data}),
    specularRoughness: .7, specularWeight: 0});
  engine.camera = camera;
  engine.scene = {meshes: [new Mesh(createPlaneGeometry(2, 2, 'vertical'), material)], lights: [], background: [0, 0, 0, 1]};
  engine.update();
  let light = 1, calls = 0;
  const model: OIDNTemporalModel = {
    getDevice: () => device, createInstance: () => model, prepareForImage: async () => {},
    async denoise(_inputs, {output}) {
      calls++;
      const {width, height} = output;
      const values = new Float32Array(width * height * 4).fill(light);
      for (let i = 3; i < values.length; i += 4) values[i] = .5;
      device.queue.writeTexture({texture: output}, values, {bytesPerRow: width * 16}, {width, height});
    },
    reset() {}, dispose() {}
  };
  const temporal = new TemporalDenoiser(engine, {type: 'oidn', model});
  const render = new Render(engine, {width: 64, height: 64});
  let sequence = temporal.begin(render, {warmupFrames: 0});
  try {
    for (const [samples, upscale, brightness] of [[4, 1, 1], [8, 1, 1], [8, 1, .1], [1, 1, 1], [8, 2, 1]]) {
      render.maxSamples = samples;
      if (upscale !== 1) { sequence.dispose(); sequence = temporal.begin(render, {upscale, warmupFrames: 0}); }
      light = brightness;
      await render.converge({samples});
      const raw = (await render.readPixels('hdr')).data;
      const frame = await sequence.push();
      const retained = (await render.readPixels('hdr')).data;
      check(raw.every((value, index) => value === retained[index]), 'Temporal filtering changed raw HDR');
      const {data, width} = await frame.readPixels();
      const center = width * width / 2;
      let min = Infinity, max = -Infinity;
      for (let x = width / 4; x < width * 3 / 4; x++) {
        const i = (center + x) * 4;
        check(data[i + 3] === .5, 'Reconstruction changed model coverage');
        const value = data[i] / light;
        min = Math.min(min, value);
        max = Math.max(max, value);
      }
      if (samples > 1 && upscale === 1) {
        check(min < .99 && max > 1.01 && min > .6 && max < 1.4, 'Expected material contrast under current lighting');
      } else check(min === 1 && max === 1, 'Single samples and upscaling must preserve the model output');
    }
    sequence.dispose();
    render.maxSamples = 1;
    calls = 0;
    sequence = temporal.begin(render);
    await render.converge({samples: 1});
    check((await sequence.push()).index === 0 && calls === 9, 'Default OIDN warmup must publish only frame zero after eight extra inputs');
    await render.converge({samples: 1});
    check((await sequence.push()).index === 1 && Number(calls) === 10, 'OIDN warmup must run only on the first push');
    sequence.dispose();
    calls = 0;
    sequence = temporal.begin(render, {warmupFrames: 2});
    render.maxSamples = 4;
    await render.converge({samples: 4});
    check((await sequence.push()).index === 0 && calls === 3, 'OIDN multi-sample warmup must honor the requested input count');
    check(render.samples === 4, 'OIDN warmup must retain the requested sample count');
    await render.converge({samples: 4});
    check((await sequence.push()).index === 1 && Number(calls) === 4, 'OIDN multi-sample warmup must publish one output per input');
  } finally { temporal.dispose(); render.dispose(); }
}
