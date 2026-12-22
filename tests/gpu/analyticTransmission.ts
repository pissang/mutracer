import {
  Camera, Engine, EnvironmentLight, Mesh, OpenPBRMaterial, Render,
  SphereLight, SpotLight, Texture, createPlaneGeometry
} from '../../src/main.js';

// A light below a thin sheet must retain its analytic identity, so transmission
// uses its radiance rather than substituting the separately displayed background.
export async function captureAnalyticTransmission(backend: 'webgpu' | 'webgl', kind = 'sphere') {
  const engine = new Engine({canvas: document.createElement('canvas'), backend});
  const render = new Render(engine, {width: 16, height: 16, bounces: 1, bevel: false,
    samplingPattern: 'sobol', directLightCandidates: 1});
  try {
    const info = await engine.init();
    const camera = new Camera({projection: 'orthographic', left: -.25, right: .25, top: .25, bottom: -.25});
    camera.position = [0, 3, 0]; camera.lookAt([0, 0, 0]); engine.camera = camera;
    const sheet = new Mesh(createPlaneGeometry(), new OpenPBRMaterial({
      baseColor: [1, 1, 1], transmissionWeight: 1, thinWalled: true, specularRoughness: 1
    }));
    const light = kind === 'spot'
      ? new SpotLight({intensity: 50, radius: 0, innerAngle: 70, outerAngle: 80})
      : new SphereLight({intensity: 50, radius: 0});
    light.position = [0, -3, 0]; light.lookAt([0, 0, 0]);
    const map = new Texture({width: 1, height: 1, data: new Float32Array([.001, .001, .001, 1])});
    engine.scene = {meshes: [sheet], lights: [light, new EnvironmentLight({map})], background: [.001, .001, .001, 1]};
    const captures = [];
    for (const radius of [0, .2]) {
      light.radius = radius;
      // Sphere intensity is radiance for finite area, candela at radius zero.
      light.intensity = kind === 'sphere' && radius > 0 ? 50 / (Math.PI * radius * radius) : 50;
      engine.update(); render.restart();
      await render.converge({samples: 1024, sampleSequenceOffset: 17, timeoutMs: 120_000});
      const pixels = (await render.readPixels('hdr')).data;
      if (!pixels.every(Number.isFinite)) throw new Error(`${kind}: non-finite transmission`);
      const rgb = pixels.filter((_, i) => i % 4 !== 3);
      captures.push({radius, mean: rgb.reduce((a, b) => a + b, 0) / rgb.length, data: Array.from(pixels)});
    }
    const ratio = captures[1].mean / captures[0].mean;
    if (ratio < .8 || ratio > 1.2) throw new Error(`${kind}: area/point transmission ratio ${ratio}`);
    return {info, kind, captures, ratio};
  } finally {render.dispose(); engine.dispose();}
}
Object.assign(window, {captureAnalyticTransmission});

// The eye sees only the diffuse receiver. The pane behind the eye blocks
// every shadow ray to the light. At normal incidence a lossless IOR 1.5
// sheet transmits (1 - .04) / (1 + .04) before tint. The second bounce
// reaches the light but excludes multiple reflections off the receiver.
export async function captureWindowLighting(kind: 'sphere' | 'environment' = 'sphere') {
  const engine = new Engine({canvas: document.createElement('canvas'), backend: 'webgpu'});
  const render = new Render(engine, {width: 32, height: 32, bounces: 2, bevel: false,
    samplingPattern: 'sobol', directLightCandidates: 1});
  try {
    await engine.init();
    const camera = new Camera({projection: 'orthographic', left: -.1, right: .1, top: .1, bottom: -.1});
    camera.position = [0, 0, 2];
    camera.lookAt([0, 0, 0]);
    engine.camera = camera;
    const plane = createPlaneGeometry(1, 1, 'vertical');
    const receiver = new Mesh(plane, new OpenPBRMaterial({baseColor: [1, 1, 1], specularWeight: 0}));
    const pane = new Mesh(plane, new OpenPBRMaterial({
      transmissionWeight: 1, transmissionColor: [1, .6, .3], specularIor: 1.5,
      thinWalled: true, specularRoughness: 0, doubleSided: true
    }));
    pane.position = [0, 0, 3];
    const wall = new Mesh(plane, new OpenPBRMaterial({baseColor: [0, 0, 0], specularWeight: 0, doubleSided: true}));
    wall.position = [0, 0, 4];
    // Cover oblique secondary connections leaving the edges of the pane.
    wall.transform[0] = wall.transform[5] = 4;
    const light = new SphereLight({radius: 1, intensity: 400});
    light.position = [0, 0, 20];
    // A compact patch centred on +Z. Fade to zero to keep bilinear
    // filtering at its boundary from dominating the variance check.
    const sky = new Float32Array(256 * 128 * 4);
    for (let i = 3; i < sky.length; i += 4) sky[i] = 1;
    for (let y = -4; y < 4; y++) for (let x = -4; x < 4; x++) {
      const v = Math.max(0, 4 - Math.hypot(x + .5, y + .5)) * 100;
      sky.set([v, v, v, 1], 4 * (256 * (64 + y) + 192 + x));
    }
    const source = kind === 'sphere' ? light :
      new EnvironmentLight({map: new Texture({width: 256, height: 128, data: sky})});
    const capture = async (meshes: Mesh[]) => {
      engine.scene = {meshes, lights: [source]};
      engine.update();
      await render.converge({samples: 512, timeoutMs: 120_000});
      const pixels = (await render.readPixels('hdr')).data;
      if (!pixels.every(Number.isFinite)) throw new Error('Non-finite window lighting');
      return [0, 1, 2].map(channel => {
        const values = pixels.filter((_, i) => i % 4 === channel);
        const mean = values.reduce((a, b) => a + b, 0) / values.length;
        const variance = values.reduce((sum, v) => sum + (v - mean) ** 2, 0) / values.length;
        return {mean, variance};
      });
    };
    const clear = await capture([receiver]);
    const glass = await capture([receiver, pane]);
    const blocked = await capture([receiver, pane, wall]);
    for (const [channel, tint] of [1, .6, .3].entries()) {
      const ratio = glass[channel].mean / clear[channel].mean;
      if (!(Math.abs(ratio - tint * .96 / 1.04) < .02) || glass[channel].variance > .02 * clear[channel].mean ** 2 ||
          blocked[channel].mean !== 0) {
        throw new Error(JSON.stringify({channel, clear, glass, blocked}));
      }
    }
    return {clear, glass, blocked};
  } finally { render.dispose(); engine.dispose(); }
}
Object.assign(window, {captureWindowLighting});
