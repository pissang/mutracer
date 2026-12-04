import {AmbientLight, Engine, Mesh, OpenPBRMaterial, Render, createPlaneGeometry} from '../../src/main';
import Camera from '../../src/scene/Camera';
import {TemporalDenoiser} from '../../src/temporal';
import {PreviewAtrousGPU} from '../../src/renderer/WGPUPreviewAtrous';
import {PreviewTaaGPU} from '../../src/renderer/WGPUPreviewTaa';
import {TemporalPostGPU} from '../../src/renderer/WGPUTemporalPost';
import {previewJitter} from '../../src/renderer/previewJitter';
import displayOrder from '../fixtures/display-order.json';

function check(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}

export async function runPreviewTaaTests() {
  const webgl = location.search === '?webgl';
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = 64;
  const engine = new Engine({canvas, backend: webgl ? 'webgl' : 'webgpu'});
  const camera = new Camera({projection: 'perspective', fov: 45});
  camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
  const surface = new Mesh(createPlaneGeometry(1, 1, 'vertical'),
    new OpenPBRMaterial({baseColor: [.7, .4, .2], specularRoughness: .6}));
  surface.transform[0] = .6; surface.transform[5] = .48;
  const light = new AmbientLight({intensity: 1});
  engine.scene = {meshes: [surface], lights: [light], background: [.13, .22, .36, 1]};
  engine.camera = camera;
  engine.update();
  const plain = new Render(engine, {width: 64, height: 64, maxSamples: 4});
  const render = new Render(engine, {width: 64, height: 64, maxSamples: 1, aovs: ['motion']});
  const options = {mode: 'interactive', historyRadius: 5, postRadius: 0, stabilizeSparkle: false,
    denoiser: {type: 'atrous', specular: false}, taa: true} as const;
  const temporal = new TemporalDenoiser(engine, options);
  temporal.attach(render);
  const events: string[] = [];
  const filter = PreviewAtrousGPU.prototype.filter;
  const resolve = PreviewTaaGPU.prototype.resolve;
  const compose = Render.prototype._composeExternalHDRDenoisedOutput;
  const post = TemporalPostGPU.prototype.setDisplayBuffer;
  let staged: GPUBuffer | undefined;
  const readStages = async (frame: {readPixels(): Promise<{data: Float32Array}>}, identical: boolean) => {
    check(staged, 'TAA did not run');
    const staging = staged;
    staged = undefined;
    try {
      await staging.mapAsync(GPUMapMode.READ);
      const before = new Float32Array(staging.getMappedRange());
      const after = (await frame.readPixels()).data;
      check(after.every(Number.isFinite), 'TAA produced a non-finite result');
      const sameRgb = after.every((value, index) => index % 4 === 3 || Math.abs(value - before[index]) < 1e-6);
      check(sameRgb === identical, `TAA history reuse differed, expected bypass=${identical}`);
      return after;
    } finally { staging.destroy(); }
  };

  try {
    await plain.converge({samples: 4, sampleSequenceOffset: 32});
    const progressive = (await plain.readPixels('hdr')).data;
    check(progressive.length === 64 * 64 * 4 && progressive.every(Number.isFinite), 'Progressive HDR is invalid');
    await render.converge({samples: 1});
    if (webgl) {
      try { await temporal.push(render); }
      catch (error) {
        check(String(error).includes('requires WebGPU'), 'Unexpected WebGL temporal capture error');
        check(!render._temporalMetadata.jitter, 'WebGL activated preview jitter');
        return {backend: 'webgl', preview: 'unavailable', hdr: 'finite'};
      }
      throw new Error('WebGL accepted a TAA frame');
    }

    PreviewAtrousGPU.prototype.filter = function (...args) {
      events.push('Atrous:SceneLinear');
      return filter.apply(this, args);
    };
    PreviewTaaGPU.prototype.resolve = function (...args) {
      events.push('TAA:SceneLinear');
      const input = args[3];
      const device = engine.device!;
      staged?.destroy();
      staged = device.createBuffer({size: input.size, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
      const encoder = device.createCommandEncoder();
      encoder.copyBufferToBuffer(input, 0, staged, 0, input.size);
      device.queue.submit([encoder.finish()]);
      return resolve.apply(this, args);
    };
    Render.prototype._composeExternalHDRDenoisedOutput = function (...args) {
      events.push('Compose:DisplayLinear');
      return compose.apply(this, args);
    };
    TemporalPostGPU.prototype.setDisplayBuffer = function (...args) {
      events.push('Post:DisplayEncoded');
      return post.apply(this, args);
    };

    for (const [index, identical] of [true, false, true, false, true].entries()) {
      if (index === 2) temporal.cut();
      if (index === 4) { light.intensity *= .5; engine.update(); }
      if (index) await render.converge({samples: 1, sampleSequenceOffset: index});
      if (index === 1) {
        const motion = (await render.readPixels('motion')).data;
        const center = (32 * 64 + 32) * 4;
        const previous = previewJitter(0), current = previewJitter(1);
        check(Math.abs(motion[center] - (current[0] - previous[0])) < 1e-3 &&
          Math.abs(motion[center + 1] - (previous[1] - current[1])) < 1e-3 && motion[center + 3] === 3,
        `A static surface did not reproject to the previous jittered sample grid: ${motion.slice(center, center + 4)}`);
      }
      events.length = 0;
      await temporal.push(render);
      for await (const frame of temporal.drain()) {
        const pixels = await readStages(frame, identical);
        if (index === 1) {
          check(pixels.some((value, i) => i % 4 === 3 && value > 0 && value < 1), 'TAA did not accumulate flat-backdrop edge coverage');
          const image = await createImageBitmap(await engine.display.toBlob(frame));
          const context = new OffscreenCanvas(64, 64).getContext('2d')!;
          context.drawImage(image, 0, 0);
          check(context.getImageData(0, 0, 64, 64).data.every((value, i) => i % 4 !== 3 || value === 255),
            'TAA changed the flat backdrop opacity');
          image.close();
        }
      }
      check(JSON.stringify(events) === JSON.stringify(displayOrder.temporalPresentation.webgpuTaa), 'TAA pass order changed');
    }
    for await (const _ of temporal.flush()) throw new Error('TAA left a pending frame after drain');
    await render.converge({samples: 1, sampleSequenceOffset: 5}); await temporal.push(render);
    for await (const frame of temporal.drain()) await readStages(frame, true);
    render.maxSamples = 16;
    const ordinaryRender = new Render(engine, {width: 64, height: 64, maxSamples: 16, aovs: ['motion']});
    const ordinaryTemporal = new TemporalDenoiser(engine, {...options, taa: false});
    ordinaryTemporal.attach(ordinaryRender);
    try {
      for (const sampleSequenceOffset of [16, 32]) {
        await render.converge({samples: 16, sampleSequenceOffset});
        check(!render._temporalMetadata.jitter, 'TAA jittered a high-sample render');
        events.length = 0;
        await temporal.push(render);
        let restored: Float32Array | undefined;
        for await (const frame of temporal.drain()) restored = (await frame.readPixels()).data;
        check(restored && restored.every(Number.isFinite), 'Invalid 16 spp result');
        check(events.length === 1 && events[0] === 'Atrous:SceneLinear', '16 spp ran the TAA resolve');

        await ordinaryRender.converge({samples: 16, sampleSequenceOffset});
        await ordinaryTemporal.push(ordinaryRender);
        let ordinary: Float32Array | undefined;
        for await (const frame of ordinaryTemporal.drain()) ordinary = (await frame.readPixels()).data;
        check(ordinary && ordinary.length === restored.length, 'Missing ordinary 16 spp result');
        const restoredBits = new Uint32Array(restored.buffer, restored.byteOffset, restored.length);
        const ordinaryBits = new Uint32Array(ordinary.buffer, ordinary.byteOffset, ordinary.length);
        check(restoredBits.every((value, index) => value === ordinaryBits[index]), '16 spp changed with TAA enabled');
      }
    } finally {
      ordinaryTemporal.dispose();
      ordinaryRender.dispose();
    }
    render.maxSamples = 1;
    await render.converge({samples: 1, sampleSequenceOffset: 6});
    await temporal.push(render);
    for await (const frame of temporal.drain()) await readStages(frame, true);
    temporal.dispose();

    const stabilized = new TemporalDenoiser(engine, {...options, postRadius: 1});
    stabilized.attach(render);
    try {
      await render.converge({samples: 1, sampleSequenceOffset: 6});
      events.length = 0;
      await stabilized.push(render);
      for await (const frame of stabilized.drain()) {
        check((await frame.readPixels()).data.every(Number.isFinite), 'Post-stabilized TAA output is invalid');
      }
      check(JSON.stringify(events) === JSON.stringify(displayOrder.temporalPresentation.webgpuTaaWithPost),
        'Post stabilization did not use composed TAA output');
    } finally { stabilized.dispose(); }

    light.intensity *= 2; engine.update();
    await plain.converge({samples: 4, sampleSequenceOffset: 32});
    const after = (await plain.readPixels('hdr')).data;
    check(after.every((value, index) => Math.abs(value - progressive[index]) < 1e-5),
      'Progressive render inherited TAA or changed its HDR result');
    return {backend: 'webgpu', preview: 'history, motion, cuts and display order verified', hdr: 'unchanged'};
  } finally {
    staged?.destroy();
    PreviewAtrousGPU.prototype.filter = filter;
    PreviewTaaGPU.prototype.resolve = resolve;
    Render.prototype._composeExternalHDRDenoisedOutput = compose;
    TemporalPostGPU.prototype.setDisplayBuffer = post;
    temporal.dispose(); render.dispose(); plain.dispose(); engine.dispose();
  }
}
