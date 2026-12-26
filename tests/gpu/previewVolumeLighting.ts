import {Camera, DirectionalLight, Engine, Mesh, OpenPBRMaterial, Render, createPlaneGeometry, type SceneVolume} from '../../src/main';
import {TemporalDenoiser, type OIDNTemporalModel} from '../../src/temporal';

// Red isolates fog lighting. Green can only reach the eye through the
// receiver, so its mean checks transmission on both the eye and light rays.
export async function verifyPreviewVolumeLighting(engine: Engine) {
  const camera = new Camera({projection: 'orthographic', left: -1, right: 1, top: 1, bottom: -1});
  camera.position = [0, 0, 3]; camera.lookAt([0, 0, 0]);
  engine.camera = camera;
  const geometry = createPlaneGeometry(4, 4, 'vertical');
  const receiver = new Mesh(geometry, new OpenPBRMaterial({baseColor: [0, .001, 0], specularWeight: 0}));
  // Normalize the isotropic single-scattering term to one. A low albedo
  // keeps higher orders negligible compared with the integration tolerance.
  const albedo = .001;
  const sun = new DirectionalLight({intensity: 4 * Math.PI / albedo});
  sun.position = [0, 0, 3]; sun.lookAt([0, 0, 0]);
  const model: OIDNTemporalModel = {
    getDevice: () => engine.device!, createInstance: () => model, prepareForImage: async () => {},
    async denoise() {}, reset() {}, dispose() {}
  };
  const filter = new TemporalDenoiser(engine, {type: 'oidn', model});
  const render = new Render(engine, {width: 96, height: 96, maxSamples: 1, bounces: 1});
  const temporal = filter.begin(render, {warmupFrames: 0});
  const layer: SceneVolume = {bounds: {min: [-8, -8, 1], max: [8, 8, 2]}, density: .4, color: [albedo, 0, 0]};
  const half = {...layer, density: layer.density / 2};

  async function measure(surface: Mesh, volumes: SceneVolume[], budget: number | 'auto' = 1) {
    render.volumeLightSamples = budget;
    engine.scene = {meshes: [surface], lights: [sun], volumes, background: [0, 0, 0, 1]};
    engine.update();
    temporal.reset();
    await render.converge({samples: 1, sampleSequenceOffset: 0});
    const {data} = await render.readPixels('hdr');
    const count = data.length / 4;
    let red = 0, green = 0, dark = 0, squared = 0;
    for (let i = 0; i < data.length; i += 4) {
      red += data[i]; green += data[i + 1];
      squared += data[i] ** 2;
      if (data[i] <= 0) dark++;
    }
    return {red: red / count, green: green / count, variance: squared / count - (red / count) ** 2, dark};
  }

  try {
    const clear = await measure(receiver, []);
    const results = [];
    for (const volumes of [[layer], [half, half], [{...layer, edgeFade: .5}]]) {
      const result = await measure(receiver, volumes);
      const faded = !!volumes[0].edgeFade;
      // The smoothstep fade integrates to half across each edge.
      const tau = layer.density * (faded ? .75 : 1);
      const tr = Math.exp(-2 * tau);
      if (!(Math.abs(result.red - (1 - tr) / 2) < .012 && Math.abs(result.green / clear.green - tr) < .025 &&
        (faded ? result.dark > 0 : result.dark === 0))) {
        throw Error('Preview volume lighting ' + JSON.stringify({result, clear, tau}));
      }
      results.push(result);
    }
    // A fixed seed must preserve the receiver paths while extra direct
    // samples reduce fog variance. Auto spends the second draw in thick fog.
    const dense = [{...layer, density: 1}];
    const thin = await measure(receiver, [half]);
    const thinAuto = await measure(receiver, [half], 'auto');
    const one = await measure(receiver, dense);
    const two = await measure(receiver, dense, 2);
    const four = await measure(receiver, dense, 4);
    const auto = await measure(receiver, dense, 'auto');
    if (!(thinAuto.red === thin.red && auto.red === two.red &&
      one.green === two.green && one.green === four.green &&
      Math.abs(four.red - (1 - Math.exp(-2)) / 2) < .012 &&
      two.variance < .65 * one.variance && four.variance < .4 * one.variance)) {
      throw Error('Volume sample budgets ' + JSON.stringify({thinAuto, one, two, four, auto}));
    }
    // A layer behind the camera is visible only in reflection.
    const mirror = new Mesh(geometry, new OpenPBRMaterial({baseColor: [1, 1, 1], baseMetalness: 1, specularRoughness: 0}));
    sun.position = [3, 0, 4]; sun.lookAt([0, 0, 0]);
    const reflected = await measure(mirror, [{...layer, bounds: {min: [-8, -8, 4], max: [8, 8, 5]}}]);
    const expected = (Math.exp(-layer.density) - Math.exp(-layer.density / .8)) / .25;
    if (!(Math.abs(reflected.red - expected) < .012 && reflected.dark === 0)) {
      throw Error('Reflected volume lighting ' + JSON.stringify(reflected));
    }
    return {results, reflected, one, two, four, auto};
  } finally { temporal.dispose(); filter.dispose(); render.dispose(); }
}
