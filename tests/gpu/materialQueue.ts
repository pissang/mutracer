import {Camera, DirectionalLight, Engine, GeometryAttribute, MaterialGraph, Mesh, OpenPBRMaterial, Render, Texture, createPlaneGeometry} from '../../src/main.js';

export async function run() {
  const region = await checkPipelines(checkRegion);
  const replay = await checkPipelines(checkReplay);
  const layers = await checkPipelines(checkLayers);
  const tangents = await checkTangents();
  const coatNormal = await checkPipelines(checkCoatNormal);
  const normalEdit = await checkNormalEdit();
  const targetSwitch = await checkPipelines(checkTargetSwitch);
  return {region, replay, layers, tangents, coatNormal, normalEdit, targetSwitch};
}

function planeScene(material: OpenPBRMaterial) {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas')});
  const camera = new Camera({projection: 'orthographic', left: -.45, right: .45, bottom: -.45, top: .45});
  camera.position = [0, 0, 3];
  engine.camera = camera;
  engine.scene = {
    meshes: [new Mesh(createPlaneGeometry(1, 1, 'vertical'), material)],
    lights: [new DirectionalLight({intensity: 2})]
  };
  return engine;
}

const planeOptions = {width: 16, height: 16, bounces: 4, samplingPattern: 'sobol'} as const;

async function capturePlane(engine: Engine, render: Render, samples = 1) {
  engine.update();
  render.restart();
  await render.converge({samples, timeoutMs: 15000});
  const {data} = await render.readPixels('hdr');
  if (!data.every(Number.isFinite)) throw Error('Nonfinite plane HDR');
  return data.slice();
}

async function checkCoatNormal() {
  const graph = new MaterialGraph({
    nodes: [
      {id: 'weight', category: 'constant', type: 'float', inputs: {value: {value: 1}}},
      {id: 'tilt', category: 'constant', type: 'vector3', inputs: {value: {value: [.6, 0, .8]}}}
    ],
    terminal: {coatWeight: {node: 'weight'}, coatNormal: {node: 'tilt'}}
  });
  const material = new OpenPBRMaterial({graph, coatWeight: 0, coatRoughness: .2, specularRoughness: .6});
  const engine = planeScene(material);
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const first = await capturePlane(engine, render, 4);
    material.coatWeight = 1;
    const second = await capturePlane(engine, render, 4);
    if (!first.every((v, i) => v === second[i])) throw Error('Graph coat normal depends on overridden coat weight');
    return {pixels: first.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkNormalEdit() {
  const graph = new MaterialGraph({
    nodes: [{id: 'rough', category: 'constant', type: 'float', inputs: {value: {value: .55}}}],
    terminal: {specularRoughness: {node: 'rough'}}
  });
  const normalMap = new Texture({width: 1, height: 1, data: new Uint8Array([230, 128, 205, 255])});
  const material = new OpenPBRMaterial({graph, normalMap});
  const engine = planeScene(material);
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const first = await capturePlane(engine, render);
    // Compile a new variant while the previously used map is inactive.
    material.normalMap = undefined;
    material.fuzzWeight = .3;
    const flat = await capturePlane(engine, render);
    material.normalMap = normalMap;
    const tilted = await capturePlane(engine, render);
    if (!flat.some((v, i) => Math.abs(v - tilted[i]) > .1)) throw Error('Restored normal map had no effect');
    material.fuzzWeight = 0;
    const restored = await capturePlane(engine, render);
    if (!first.every((v, i) => v === restored[i])) throw Error('Normal edit changed the original image');
    return {pixels: first.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkTargetSwitch() {
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph}));
  const full = new Render(engine, {...planeOptions, width: 512, height: 128});
  const small = new Render(engine, planeOptions);
  const begin = GPUCommandEncoder.prototype.beginComputePass;
  let passes = 0;
  GPUCommandEncoder.prototype.beginComputePass = function (descriptor) {
    if (descriptor?.label === 'Path trace') passes++;
    return begin.call(this, descriptor);
  };
  try {
    await engine.init();
    const first = await capturePlane(engine, full);
    await capturePlane(engine, small);
    passes = 0;
    const restored = await capturePlane(engine, full);
    if (passes !== 1) throw Error(`Returning to full size took ${passes} trace passes`);
    if (!first.every((v, i) => v === restored[i])) throw Error('Target switch changed the original image');
    return {pixels: first.length / 4};
  } finally {
    GPUCommandEncoder.prototype.beginComputePass = begin;
    small.dispose();
    full.dispose();
    engine.dispose();
  }
}

// A +Z plane's fallback tangent points along +X. Off-axis illumination
// distinguishes it from a valid +Y tangent on an anisotropic metal.
async function checkTangents() {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas')});
  const camera = new Camera({projection: 'orthographic', left: -.75, right: .75, bottom: -.75, top: .75});
  camera.position = [0, 0, 3];
  engine.camera = camera;
  const light = new DirectionalLight({intensity: 2});
  light.position = [.3, .1, 2];
  light.lookAt([0, 0, 0]);
  const render = new Render(engine, {width: 48, height: 48, bounces: 4, samplingPattern: 'sobol'});
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  async function capture(material: OpenPBRMaterial, x: number, y: number) {
    const plane = createPlaneGeometry(1, 1, 'vertical');
    const data = new Float32Array(plane.vertexCount * 3);
    for (let i = 0; i < data.length; i += 3) data.set([x, y, 0], i);
    plane.tangent = new GeometryAttribute(data, 3);
    engine.scene = {meshes: [new Mesh(plane, material)], lights: [light]};
    engine.update();
    await render.converge({samples: 4, timeoutMs: 10000});
    return (await render.readPixels('hdr')).data.slice();
  }
  try {
    await engine.init();
    for (const surface of [undefined, graph]) {
      const material = new OpenPBRMaterial({
        baseMetalness: 1, specularRoughness: .4, specularAnisotropy: .64, graph: surface
      });
      const reference = await capture(material, 1, 0);
      const fallback = await capture(material, 0, 0);
      const rotated = await capture(material, 0, 1);
      if (!reference.every((v, i) => Number.isFinite(v) && v === fallback[i]) ||
          !rotated.every(Number.isFinite) || !rotated.some((v, i) => Math.abs(v - reference[i]) > .1)) {
        throw Error(`Anisotropic tangent mismatch (graph=${!!surface})`);
      }
    }
    return {pixels: 48 * 48};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkPipelines(exercise: () => Promise<{pixels: number}>) {
  const original = GPUDevice.prototype.createComputePipelineAsync;
  let mains = 0, graphs = 0;
  GPUDevice.prototype.createComputePipelineAsync = function (descriptor) {
    if (descriptor.label === 'Ray Trace' && descriptor.compute.entryPoint === 'main') mains++;
    if (descriptor.compute.entryPoint === 'graphPass') graphs++;
    return original.call(this, descriptor);
  };
  try {
    const result = await exercise();
    if (mains !== 1 || graphs !== 1) throw Error(JSON.stringify({mains, graphs}));
    return {mains, graphs, ...result};
  } finally {
    GPUDevice.prototype.createComputePipelineAsync = original;
  }
}

// The offset must exceed the margin and alignment of the padded region.
// A replay with another main can hide a bad queue address in the final HDR.
async function checkRegion() {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas')});
  const camera = new Camera({projection: 'orthographic'});
  camera.position = [0, 0, 3];
  engine.camera = camera;
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  engine.scene = {
    meshes: [new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial({graph}))],
    lights: [new DirectionalLight({intensity: 2})]
  };
  // Include the partial final workgroup and compare the same pixels across
  // two target sizes sharing one trace pipeline and its scratch queue.
  const options = {width: 1251, height: 773, bounces: 4, samplingPattern: 'sobol'} as const;
  const region = {x: 545, y: 337, width: 706, height: 436};
  const full = new Render(engine, options), part = new Render(engine, {...options, region});
  try {
    await engine.init();
    engine.update();
    for (const render of [full, part]) await render.converge({samples: 4, timeoutMs: 15000});
    const frame = await full.readPixels('hdr'), crop = await part.readPixels('hdr');
    if (crop.width !== region.width || crop.height !== region.height) {
      throw Error(JSON.stringify({width: crop.width, height: crop.height}));
    }
    for (let y = 0; y < crop.height; y++) {
      const offset = ((region.y + y) * frame.width + region.x) * 4;
      for (let i = 0; i < crop.width * 4; i++) {
        const expected = frame.data[offset + i];
        if (!Number.isFinite(expected) || crop.data[y * crop.width * 4 + i] !== expected) {
          throw Error(`Material region mismatch at row ${y}, component ${i}`);
        }
      }
    }
    return {pixels: crop.width * crop.height};
  } finally {
    part.dispose();
    full.dispose();
    engine.dispose();
  }
}

async function checkReplay() {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas')});
  const camera = new Camera({projection: 'perspective', aspect: 16 / 9});
  camera.position = [0, 0, 3];
  camera.lookAt([0, 0, 0]);
  engine.camera = camera;
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  const plane = createPlaneGeometry(5, 5, 'vertical');
  const metal = new OpenPBRMaterial({baseColor: [0.97, 0.94, 0.88], specularRoughness: 0.001});
  const mirror = new Mesh(plane, metal);
  mirror.position = [0, 0, 0.4];
  // The camera cannot see the graph directly. Both the radiance path
  // and the fog-free guide walk can hit it after reflecting off the metal.
  const receiver = new Mesh(plane, new OpenPBRMaterial({graph, doubleSided: true, baseColor: [0.1, 0.5, 0.2]}));
  receiver.position = [0, 0, 4];
  engine.scene = {
    meshes: [mirror, receiver], lights: [new DirectionalLight({intensity: 2})],
    volumes: [{bounds: {min: [-2, -2, -2], max: [2, 2, 2]}, density: 0.1}]
  };
  const render = new Render(engine, {width: 320, height: 180, bounces: 4, samplingPattern: 'sobol', maxSamples: 4});
  try {
    await engine.init();
    async function frame(metalness: number) {
      metal.baseMetalness = metalness;
      engine.update();
      render.restart();
      await render.converge({samples: 4, timeoutMs: 10000});
      const {data} = await render.readPixels('hdr');
      if (!data.every(Number.isFinite)) throw Error('Nonfinite HDR during volume replay');
      return data;
    }
    const first = await frame(0);
    const reflected = await frame(1);
    const restored = await frame(0);
    if (!first.some((v, i) => v !== reflected[i])) throw Error('Metalness edit did not change the image');
    if (!first.every((v, i) => v === restored[i])) throw Error('Replay changed the original image');
    return {pixels: restored.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// Null sheets consume primary queries independently of the scattering budget.
// A short queue used to discard the frame and compile a second trace pipeline.
async function checkLayers() {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas')});
  const camera = new Camera({projection: 'perspective', aspect: 16 / 9});
  camera.position = [0, 0, 3];
  camera.lookAt([0, 0, 0]);
  engine.camera = camera;
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  const plane = createPlaneGeometry(5, 5, 'vertical');
  const clear = new OpenPBRMaterial({alphaMode: 'blend', opacity: 0, graph});
  const sheets = Array.from({length: 32}, (_, i) => {
    const mesh = new Mesh(plane, clear);
    mesh.position = [0, 0, 1.7 - i * 0.05];
    return mesh;
  });
  const receiver = new Mesh(plane, new OpenPBRMaterial({graph}));
  engine.scene = {
    meshes: [...sheets, receiver], lights: [new DirectionalLight({intensity: 2})],
    volumes: [{bounds: {min: [-2, -2, -2], max: [2, 2, 2]}, density: 0.1}]
  };
  const render = new Render(engine, {width: 160, height: 90, bounces: 4, samplingPattern: 'sobol', maxSamples: 4});
  try {
    await engine.init();
    engine.update();
    for (const samples of [1, 4]) {
      await render.converge({samples, timeoutMs: 10000});
      const {data} = await render.readPixels('hdr');
      if (!data.every(Number.isFinite) || !data.some((v, i) => i % 4 !== 3 && v > 0)) {
        throw Error('Invalid HDR behind transparent sheets');
      }
    }
    return {pixels: render.width * render.height};
  } finally {
    render.dispose();
    engine.dispose();
  }
}
