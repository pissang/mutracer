import {Camera, createPlaneGeometry, Engine, Mesh, OpenPBRMaterial, RectLight, Render} from '../../src/main';
import {createTemporal} from '../temporalWindows';

// A lateral camera translation moves the mirror by six pixels, the virtual
// panel by two and the environment by zero. The panel's right edge crosses
// a pixel whose center ray misses the light in both frames.
export async function exerciseAnalyticReflection(engine: Engine, device: GPUDevice) {
  const size = 64, samples = 16;
  const geometry = createPlaneGeometry(1, 1, 'vertical');
  const mirror = new Mesh(geometry, new OpenPBRMaterial({
    baseColor: [1,1,1], baseMetalness: 1, specularRoughness: .02
  }));
  const blocker = new Mesh(geometry, new OpenPBRMaterial());
  blocker.position = [-1.3, 0, 3];
  blocker.lookAt([-1.3, 0, 4]);
  const lamp = new RectLight({size: [1.65, 1.65], intensity: 8});
  lamp.position = [0, 0, 4];
  const camera = new Camera({projection: 'perspective', fov: 90, aspect: 1});
  const previous = {scene: engine.scene, camera: engine.camera};
  const render = new Render(engine, {width: size, height: size, maxSamples: samples, bounces: 2});
  const temporal = createTemporal(engine, {reflectionMotion: true, historyRadius: 1,
    postRadius: 0, stabilizeSparkle: false, denoiser: null});
  const raw: number[] = [], accumulated: number[] = [];
  const pixel = (size / 2 * size + size / 2 + 4) * 4;
  try {
    engine.scene = {meshes: [mirror, blocker], lights: [lamp]};
    engine.camera = camera;
    temporal.attach(render);
    for (let frame = 0; frame < 2; frame++) {
      camera.position = [frame * .375, 0, 2];
      engine.update();
      await render.converge({samples, sampleSequenceOffset: samples * frame});
      raw.push((await render.readPixels('hdr')).data[pixel]);
      await temporal.push(render);
    }
    await render._captureTemporal(async input => {
      if (!input.reflection) throw Error('Missing mirror endpoints');
      const row = size * 8 * 4;
      const buffer = device.createBuffer({size: row, usage: GPUBufferUsage.MAP_READ | GPUBufferUsage.COPY_DST});
      try {
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(input.reflection.records, (2 * size + size / 2) * row, buffer, 0, row);
        device.queue.submit([encoder.finish()]);
        await buffer.mapAsync(GPUMapMode.READ);
        const data = new Float32Array(buffer.getMappedRange());
        const ids = new Uint32Array(data.buffer);
        const light = size / 2 * 8, sky = light + 5 * 8, mesh = light - 6 * 8;
        if (Math.abs(data[light + 2] - 4) > .01 || Math.abs(data[light + 4] - 2) > .01 ||
            Math.abs(data[light + 6] - 6) > .01 || ids[light + 1] === ids[sky + 1] ||
            data[sky + 2] >= 0 || Math.abs(data[sky + 4]) > .01 || ids[mesh] !== blocker.aovId) {
          throw Error('Incorrect light, environment or occluded endpoint: ' +
            JSON.stringify([light, sky, mesh].map(i => [ids[i], ids[i+1], ...data.slice(i+2, i+8)])));
        }
      } finally { buffer.destroy(); }
    });
    for await (const frame of temporal.flush()) accumulated.push((await frame.readPixels('accumulated')).data[pixel]);
    if (raw[0] - raw[1] < 1 || accumulated.length !== 2 || raw.some((v,i) => Math.abs(accumulated[i] - v) > .01)) {
      throw Error('Light edge leaked into environment history: ' + JSON.stringify({raw, accumulated}));
    }
    return {raw, accumulated};
  } finally {
    temporal.dispose();
    render.dispose();
    engine.scene = previous.scene;
    engine.camera = previous.camera;
    engine.update();
  }
}
