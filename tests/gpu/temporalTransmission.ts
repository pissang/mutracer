import {Camera, createPlaneGeometry, Engine, Mesh, OpenPBRMaterial, Render} from '../../src/main';
import {createTemporal} from '../temporalWindows';
import {type TemporalFrame} from '../../src/temporal';

// The pane stays fixed while a card behind it moves. All primary motion,
// normals and depths remain valid, even at a complete change of color.
export async function exerciseTransmission(engine: Engine, reflectionMotion: boolean) {
  const geometry = createPlaneGeometry(1, 1, 'vertical');
  const pane = new Mesh(geometry, new OpenPBRMaterial({
    thinWalled: true, transmissionWeight: 1, specularIor: 1.01, specularRoughness: 0,
  }));
  const card = (red: number, blue: number) => new Mesh(geometry, new OpenPBRMaterial({
    baseColor: [0, 0, 0], emissionColor: [red, .25, blue], emissionLuminance: 1, specularWeight: 0,
  }));
  const near = card(1, 0), middle = card(0, 1), far = card(0, .96875);
  const camera = new Camera({projection: 'orthographic', left: -.5, right: .5, top: .5, bottom: -.5});
  camera.position = [0, 0, 2];
  const scene = engine.scene, previousCamera = engine.camera;
  const size = 32, at = 4 * (size * (size / 2) + size / 2);
  const render = new Render(engine, {width: size, height: size, bounces: 4, maxSamples: 4, aovs: ['centerDepth']});
  const temporal = createTemporal(engine, {reflectionMotion, historyRadius: 1,
    postRadius: 0, stabilizeSparkle: false, denoiser: null});
  try {
    engine.scene = {meshes: [pane, near, middle, far], lights: []};
    engine.camera = camera;
    far.position = [0, 0, -3];
    temporal.attach(render);
    const samples: number[][] = [], result: number[][] = [];
    const read = async (frame: TemporalFrame) => {
      const {data} = await frame.readPixels('accumulated');
      result.push([data[at], data[at + 2]]);
    };
    for (let i = 0; i < 3; i++) {
      near.position = [i > 0 ? 3 : 0, 0, -1];
      middle.position = [i > 1 ? 3 : 0, 0, -2];
      engine.update();
      await render.converge({samples: 4, sampleSequenceOffset: 4 * i});
      const {data} = await render.readPixels('hdr');
      samples.push([data[at], data[at + 2]]);
      const depth = (await render.readPixels('centerDepth')).data;
      if (depth[at + 3] !== 1 || Math.abs(depth[at] - 2) > 1e-4) throw Error('Missing glass primary');
      await temporal.push(render);
      for await (const frame of temporal.drain()) await read(frame);
    }
    for await (const frame of temporal.flush()) await read(frame);
    if (samples[0][0] < .9 || samples[1][1] < .9 || samples[2][1] >= samples[1][1] ||
        result[0][1] > .001 || result[1][0] > .001 ||
        !(result[2][1] > samples[2][1] && result[2][1] < samples[1][1])) {
      throw Error('Expected rejection in both directions and reuse on matching glass: ' +
        JSON.stringify({reflectionMotion, samples, result}));
    }
  } finally {
    temporal.dispose();
    render.dispose();
    engine.scene = scene;
    engine.camera = previousCamera;
    engine.update();
  }
}
