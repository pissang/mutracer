import {mat4} from 'gl-matrix';
import {parseMaterialX} from '../../src/materialx.js';
import {DirectionalLight, Engine, EnvironmentLight, Mesh, OpenPBRMaterial, RectLight, Render, SphereLight, Texture, createPlaneGeometry} from '../../src/main.js';

// The camera at z=2 sees the diffuse receiver. Only light paths see the panes.
// An index-matched clear sheet must preserve each sample, including MIS, even
// when the environment sampler almost always chooses the bright patch.
export async function checkTransparentShadows(engine: Engine, failures: string[]) {
  const width = 128, height = 64;
  const data = new Float32Array(width * height * 4).fill(1);
  for (let i = 0; i < width * height; ++i) {
    const radius2 = (i % width - 95) ** 2 + (Math.floor(i / width) - 33) ** 2;
    data.fill(0.05 + 40 * Math.exp(-radius2 / 12), 4 * i, 4 * i + 3);
  }
  const light = new EnvironmentLight({map: new Texture({data, width, height})});
  const plane = createPlaneGeometry(1, 1, 'vertical');
  function surface(z: number, material: OpenPBRMaterial) {
    const mesh = new Mesh(plane, material);
    mesh.transform[0] = mesh.transform[5] = 16;
    mesh.position = [0, 0, z];
    return mesh;
  }
  const receiver = surface(0, new OpenPBRMaterial({baseColor: [1, 1, 1], specularWeight: 0}));
  const clear = new OpenPBRMaterial({
    transmissionWeight: 1, specularIor: 1, specularRoughness: 0, thinWalled: true, doubleSided: true
  });
  const first = surface(3, clear), second = surface(4, clear);
  const stop = surface(5, new OpenPBRMaterial({baseColor: [0, 0, 0], specularWeight: 0, doubleSided: true}));
  // Close the sides so grazing paths cannot miss the finite sheets.
  const sides = [0, 1, 2, 3].map(i => {
    const wall = surface(0, stop.materials[0]);
    if (i < 2) mat4.fromXRotation(wall.transform, Math.PI / 2);
    else mat4.fromYRotation(wall.transform, Math.PI / 2);
    mat4.scale(wall.transform, wall.transform, [16, 16, 1]);
    const offset = i % 2 ? 8 : -8;
    wall.position = i < 2 ? [0, offset, 0] : [offset, 0, 0];
    return wall;
  });
  const lights: (EnvironmentLight | RectLight | SphereLight | DirectionalLight)[] = [light];
  const capture = async (render: Render, ...panes: Mesh[]) => {
    engine.scene = {meshes: [receiver, ...sides, ...panes], lights: [...lights]};
    engine.update();
    await render.converge({samples: 64, sampleSequenceOffset: 31});
    return (await render.readPixels('hdr')).data.slice();
  };
  const settings = {width: 16, height: 16, bevel: false};
  const render = new Render(engine, {...settings, bounces: 3});
  const shallow = new Render(engine, {...settings, bounces: 1});
  try {
    // A clear pane between a receiver and an emitter must preserve the
    // original solid-angle PDF. A light before it must be counted once.
    const area = new RectLight({size: [4, 4], intensity: 6});
    const sphere = new SphereLight({intensity: 6, radius: 1});
    const sun = new DirectionalLight({intensity: 3});
    const emitter = surface(6, new OpenPBRMaterial({
      baseColor: [0, 0, 0], specularWeight: 0, emissionColor: [1, 1, 1], emissionLuminance: 6, doubleSided: true
    }));
    emitter.transform[0] = emitter.transform[5] = 2;
    const checkSheets = async (label: string, ...targets: Mesh[]) => {
      const open = await capture(render, ...targets);
      const through = await capture(render, first, second, ...targets);
      const error = through.reduce((max, v, i) => Math.max(max, Math.abs(v - open[i])), 0);
      if (!open.some((v, i) => i % 4 !== 3 && v > 0) || !(error < .002)) {
        failures.push(`Two clear sheets changed ${label} MIS by ${error} with ${render.directLightCandidates} candidates`);
      }
    };
    for (const candidates of [1, 4]) {
      render.directLightCandidates = candidates;
      await checkSheets('environment');
      await checkSheets('mesh', emitter);
      area.position = [0, 0, 6];
      sphere.position = [1, 0, 7];
      lights.push(area, sphere, sun);
      await checkSheets('mixed light');
      area.position = [0, 0, 2.5];
      await checkSheets('foreground area light');
      lights.length = 0;
      await checkSheets('emissive mesh without sky', emitter);
      area.position = [0, 0, 6];
      lights.push(area, sphere);
      await checkSheets('local lights without sky');
      area.position = [0, 0, 2.5];
      await checkSheets('foreground area light without sky');
      lights.splice(0, lights.length, light);
    }
    area.position = [0, 0, 6];
    lights.push(area, sphere, sun);
    const exhausted = await capture(shallow, first, second);
    const blocked = await capture(render, first, second, stop);
    for (const [label, pixels] of [['bounce limit', exhausted], ['opaque blocker', blocked]] as const) {
      if (!pixels.every((v, i) => i % 4 === 3 || Math.abs(v) < .001)) failures.push(`Shadow leaked past ${label}`);
    }
    lights.length = 1;
    clear.specularIor = 1.5;
    // Only one sheet fits. A reflection returns to the receiver and cannot
    // contribute. The bright lobe is close to normal, so expect about 12/13.
    const open = await capture(shallow);
    const glass = await capture(shallow, first);
    const red = (pixels: Float32Array) => pixels.reduce((sum, v, i) => i % 4 === 0 ? sum + v : sum, 0);
    const ratio = red(glass) / red(open);
    if (!(Math.abs(ratio - 12 / 13) < .015)) failures.push(`Unexpected thin glass throughput ${ratio}`);
    clear.transmissionColor = [1, 0, 1];
    const tinted = await capture(render, first);
    if (!tinted.every((v, i) => i % 4 === 3 || (i % 4 === 1 ? Math.abs(v) < .001 : v > .1))) {
      failures.push('Environment shadow did not respect the transmission tint');
    }

    clear.transmissionColor = [1, 1, 1];
    clear.transmissionWeight = .5;
    const half = red(await capture(shallow, first)) / red(glass);
    if (!(Math.abs(half - .5) < .015)) failures.push(`Partial sheet MIS ratio ${half}`);

    // The opaque part of a double-sided sheet sees air on either side.
    // Let some paths bounce back from the receiver to exercise that part.
    const reversed = surface(3, clear);
    reversed.transform[0] *= -1;
    reversed.transform[10] *= -1;
    const front = red(await capture(render, first));
    const back = red(await capture(render, reversed));
    if (!(Math.abs(front / back - 1) < .005)) failures.push(`Sheet orientation changed reflectance: ${front}, ${back}`);

    // A delta sun has no competing BSDF hit. With no environment this
    // isolates straight transmission from every other light source.
    lights.splice(0, lights.length, sun);
    clear.transmissionWeight = 1;
    const channelMean = (pixels: Float32Array, c: number) =>
      pixels.reduce((sum, v, i) => i % 4 === c ? sum + v : sum, 0) * 4 / pixels.length;
    const direct = channelMean(await capture(shallow), 0);
    const checkDirect = async (label: string, expected: number | number[]) => {
      const pixels = await capture(shallow, first);
      const rgb = [0, 1, 2].map(c => channelMean(pixels, c) / direct);
      if (rgb.some((v, i) => !(Math.abs(v - (typeof expected === 'number' ? expected : expected[i])) < .006))) {
        failures.push(`${label}: direct transmission ${rgb}, expected ${expected}`);
      }
    };
    // A rough BSDF may connect to the sun at the pane itself. Check
    // against an equivalent full-BSDF material, not a black image.
    const checkFallback = async (label: string) => {
      const actual = await capture(shallow, first);
      clear.specularColorMap = new Texture({width: 1, height: 1, data: new Uint8Array([255, 255, 255, 255])});
      const ordinary = await capture(shallow, first);
      clear.specularColorMap = undefined;
      if (!actual.every((v, i) => Math.abs(v - ordinary[i]) < .002)) {
        failures.push(`${label}: expected ordinary scattering`);
      }
    };
    clear.specularRoughness = .004;
    await checkDirect('near-specular', 12 / 13);
    clear.specularRoughness = .005;
    await checkFallback('rough fallback');
    clear.specularRoughness = 0;
    clear.transmissionWeight = .5;
    await checkDirect('half transmission', 6 / 13);
    clear.transmissionMap = new Texture({width: 1, height: 1, data: new Uint8Array([85, 255, 0, 255])});
    await checkDirect('transmission map red channel times weight', 2 / 13);
    const mask = new Uint8Array(256 * 4);
    mask.fill(255, mask.length / 2);
    clear.transmissionMap = new Texture({width: 256, height: 1, data: mask});
    const patterned = await capture(shallow, first);
    const left = patterned[4 * (8 * settings.width + 1)] / direct;
    const right = patterned[4 * (8 * settings.width + 14)] / direct;
    if (!(Math.min(left, right) < .01 && Math.abs(Math.max(left, right) - 6 / 13) < .02)) {
      failures.push(`Transmission mask did not follow the pane UVs: ${left}, ${right}`);
    }
    clear.transmissionMap = undefined;
    clear.transmissionWeight = 1;
    clear.coatWeight = 1;
    clear.coatRoughness = 0;
    clear.coatIor = 1.5;
    // Index-matched substrate, one passage through the tinted coating.
    clear.coatColor = [.25, 1, 1];
    await checkDirect('tinted coat', [.48, .96, .96]);
    clear.coatRoughness = .25;
    await checkFallback('rough coat fallback');
    clear.coatWeight = 0;
    clear.thinFilmWeight = 1;
    clear.thinFilmThickness = .4;
    clear.thinFilmIor = 1.35;
    // Normal-incidence Airy reflectance for a 400 nm lossless film.
    const film = [620, 540, 450].map(wavelength => {
      const a = (1 - 1.35) / (1 + 1.35), b = (1.35 - 1.5) / (1.35 + 1.5);
      const cross = 2 * a * b * Math.cos(4 * Math.PI * 1.35 * 400 / wavelength);
      const f = (a * a + b * b + cross) / (1 + a * a * b * b + cross);
      return (1 - f) / (1 + f);
    });
    await checkDirect('thin film', film);
    clear.thinFilmWeight = 0;
    // A live graph can override otherwise eligible sheet parameters. Editing
    // and removing it must switch the same material back to direct transmission.
    const {graph} = parseMaterialX(`<materialx version="1.39">
      <noise2d name="Grain" type="float">
        <input name="amplitude" type="float" value="0.03"/>
        <input name="pivot" type="float" value="0.1"/>
      </noise2d>
      <open_pbr_surface name="Panel" type="surfaceshader">
        <input name="specular_roughness" type="float" nodename="Grain"/>
      </open_pbr_surface>
      <surfacematerial name="Window" type="material">
        <input name="surfaceshader" type="surfaceshader" nodename="Panel"/>
      </surfacematerial>
    </materialx>`);
    if (!graph) throw new Error('Expected a MaterialX roughness graph');
    clear.graph = graph;
    const frosted = await capture(shallow, first);
    graph.setInput('Grain', 'pivot', {type: 'float', value: .38});
    const edited = await capture(shallow, first);
    if (edited.every((v, i) => v === frosted[i])) failures.push('MaterialX roughness edit left the pane unchanged');
    clear.graph = undefined;
    await checkDirect('clear glass after removing MaterialX', 12 / 13);
    clear.geometryThinWalled = false;
    await checkFallback('solid fallback');
  } finally {
    shallow.dispose();
    render.dispose();
  }
}
