import {Camera, DirectionalLight, Engine, GeometryAttribute, MaterialGraph, Mesh, OpenPBRMaterial, Render, Texture, createPlaneGeometry} from '../../src/main.js';
import {TemporalDenoiser} from '../../src/temporal.js';
import {materialGraphShader} from '../../src/renderer/materialGraph/shader.js';
import {MaterialGraphState} from '../../src/renderer/materialGraph/state.js';
import {universalEditingConstants} from '../../src/renderer/wgpuEditingVariant.js';
import {materialQueueOptions, wgpuShaderSource} from '../../src/renderer/wgpuShaderSource.js';

// Web cameras normally include a raster window. The queued guide entry
// also has to compile with the smaller full-frame camera layout.
async function checkFullFrameGuide(device: GPUDevice, material: OpenPBRMaterial) {
  const state = new MaterialGraphState();
  state.request([material]);
  const constants = universalEditingConstants({});
  const queue = materialQueueOptions(constants, constants.SAMPLING_PATTERN, false, {runtimeVertexLayout: true});
  const materialHooks = materialGraphShader(state.requested, true, true, [], queue);
  if (materialHooks.queuedPair !== 'split') throw Error('Expected a queued guide entry');
  const code = wgpuShaderSource(constants, {
    materialHooks, pairedTransmissionGuides: true, transmissionDenoisingGuides: true,
    compactVertices: true, runtimeVertexLayout: true, hasDisplacement: false, hasAlpha: false,
    hasSceneAlpha: true, hasAnisotropyDirections: true, hasCoatNormals: true, blasLayoutMask: 1
  }, true);
  const info = await device.createShaderModule({code}).getCompilationInfo();
  const errors = info.messages.filter(message => message.type === 'error');
  if (errors.length) throw Error(errors.map(message => message.message).join('\n'));
}

export async function run() {
  const editing = await checkEditingGraphs();
  const inline = await checkPipelines(checkInlineEdits, {mains: 1, graphs: 0, guides: 0, orders: 0});
  const surface = await checkPipelines(() => checkTransmission(false), {mains: 1, graphs: 0, guides: 1, orders: 0});
  const viewport = await checkPipelines(checkLeanViewport, {mains: 2, graphs: 0, guides: 2, orders: 0});
  const volume = await checkPipelines(() => checkTransmission(true));
  const emission = await checkPipelines(checkFogEmission);
  const edits = await checkPipelines(checkScalarEdits);
  const outputs = await checkPipelines(checkWeightOutputs, {mains: 1, guides: 0, orders: 0, graphs: 3});
  const region = await checkPipelines(checkRegion);
  const replay = await checkPipelines(checkReplay);
  const layers = await checkPipelines(() => checkLayers(false));
  const framedLayers = await checkPipelines(() => checkLayers(true));
  const coincident = await checkPipelines(checkCoincidentLayers);
  const tangents = await checkTangents();
  const coatNormal = await checkPipelines(checkCoatNormal);
  const normalEdit = await checkNormalEdit();
  const targetSwitch = await checkPipelines(checkTargetSwitch);
  const guides = await checkPipelines(() => checkQueuedGuides(false), {mains: 2, graphs: 2, guides: 2, orders: 0});
  const sortedGuides = await checkPipelines(() => checkQueuedGuides(true), {mains: 1, guides: 1, orders: 1});
  return {editing, inline, surface, viewport, volume, emission, edits, outputs, region, replay, layers, framedLayers, coincident, tangents, coatNormal, normalEdit, targetSwitch, guides, sortedGuides};
}

// A second program keeps queue-specific tests on the deferred path without
// changing the visible material, its graph edits or the expected pipeline counts.
function includeSecondGraph(engine: Engine) {
  const graph = new MaterialGraph({
    nodes: [{id: 'color', category: 'constant', type: 'color3', inputs: {value: {value: [.2, .3, .4]}}}],
    terminal: {baseColor: {node: 'color'}}
  });
  const mesh = new Mesh(createPlaneGeometry(1, 1, 'vertical'), new OpenPBRMaterial({graph}));
  mesh.position = [100, 0, 0];
  engine.scene!.meshes.push(mesh);
}

function planeScene(material: OpenPBRMaterial, mode: 'queued' | 'inline' | 'editing' = 'queued') {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas'),
    shaderPrefetch: mode === 'editing' ? 'editing' : 'off'});
  const camera = new Camera({projection: 'orthographic', left: -.45, right: .45, bottom: -.45, top: .45});
  camera.position = [0, 0, 3];
  engine.camera = camera;
  engine.scene = {
    meshes: [new Mesh(createPlaneGeometry(1, 1, 'vertical'), material)],
    lights: [new DirectionalLight({intensity: 2})]
  };
  if (mode === 'queued' && material.graph) includeSecondGraph(engine);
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

// Every direct lighting draw in the fog must evaluate the red emitter.
// Falling back to its white slot on additional draws leaks green and blue.
async function checkFogEmission() {
  const graph = new MaterialGraph({
    nodes: [{id: 'red', category: 'constant', type: 'color3', inputs: {value: {value: [1, 0, 0]}}}],
    terminal: {emissionColor: {node: 'red'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph, emissionColor: [1, 1, 1], emissionLuminance: 1}));
  engine.scene!.lights = [];
  engine.scene!.volumes = [{bounds: {min: [-2, -2, -2], max: [2, 2, 2]}, density: .5}];
  const render = new Render(engine, {...planeOptions, volumeLightSamples: 4});
  try {
    await engine.init();
    const hdr = await capturePlane(engine, render, 4);
    if (!hdr.some((v, i) => i % 4 === 0 && v > 0)) throw Error('Missing fog emitter');
    for (let i = 0; i < hdr.length; i += 4) {
      if (hdr[i + 1] !== 0 || hdr[i + 2] !== 0) throw Error(`Wrong fog emission at ${i / 4}: ${hdr.slice(i, i + 3)}`);
    }
    return {pixels: hdr.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// Start opaque so a cached glass pipeline cannot hide a first-edit compile.
async function checkTransmission(volume: boolean) {
  const graph = volume ? new MaterialGraph({
    nodes: [{id: 'rough', category: 'constant', type: 'float', inputs: {value: {value: .2}}}],
    terminal: {specularRoughness: {node: 'rough'}}
  }) : undefined;
  const material = new OpenPBRMaterial({baseColor: [.8, .2, .1], graph});
  const engine = planeScene(material);
  if (volume) engine.scene!.volumes = [{bounds: {min: [-2, -2, -2], max: [2, 2, 2]}, density: .1}];
  const render = new Render(engine, {...planeOptions, width: 65, height: 37, batchSamples: true});
  try {
    await engine.init();
    const frame = (weight: number) => {
      material.transmissionWeight = weight;
      return capturePlane(engine, render, 4);
    };
    const opaque = await frame(0);
    const glass = await frame(.85);
    const partial = await frame(.55);
    if (!glass.some((v, i) => v !== opaque[i]) || !partial.some((v, i) => v !== glass[i])) {
      throw Error('Transmission weight did not affect HDR');
    }
    for (const [weight, reference] of [[0, opaque], [.85, glass]] as const) {
      const restored = await frame(weight);
      if (!restored.every((v, i) => v === reference[i])) throw Error('Transmission edit changed restored HDR');
    }
    return {pixels: render.width * render.height};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// Even without a material queue, the ordinary and viewport targets need
// different main modules. Repeated switches should only bind cached pipelines.
async function checkLeanViewport() {
  const engine = planeScene(new OpenPBRMaterial({baseMetalness: 1, specularRoughness: .01}));
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const reference = await capturePlane(engine, render, 4);
    await checkViewportSwitch(engine, render, reference);
    return {pixels: reference.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkEditingGraphs() {
  // Amplify interpolation errors before quantizing to the half-float HDR target.
  const uvGraph = new MaterialGraph({nodes: [
    {id: 'uv', category: 'texcoord', type: 'vector2'},
    {id: 'u', category: 'extract', type: 'float', inputs: {in: {type: 'vector2', connection: {node: 'uv'}}, index: {type: 'integer', value: 0}}},
    {id: 'scale', category: 'multiply', type: 'float', inputs: {in1: {connection: {node: 'u'}}, in2: {value: 8192}}},
    {id: 'stripe', category: 'sin', type: 'float', inputs: {in: {connection: {node: 'scale'}}}}
  ], terminal: {specularRoughness: {node: 'stripe'}}});
  const uvMaterial = new OpenPBRMaterial({graph: uvGraph});
  const reference = planeScene(uvMaterial, 'inline');
  function transformPlane(e: Engine) {
    const plane = e.scene!.meshes[0];
    if (!(plane instanceof Mesh)) throw Error('Expected a plane mesh');
    plane.transform[0] = 1.23;
    plane.transform[5] = 1.17;
    plane.position = [.127, .071, 0];
  }
  transformPlane(reference);
  const direct = new Render(reference, {...planeOptions, maxSamples: 1});
  let expected, projected;
  try {
    await reference.init();
    expected = await capturePlane(reference, direct);
    uvMaterial.uvProjection = 'triplanar';
    projected = await capturePlane(reference, direct);
  } finally {
    direct.dispose();
    reference.dispose();
  }

  const graph = new MaterialGraph({
    nodes: [{id: 'n0', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'n0'}}
  });
  const material = new OpenPBRMaterial({graph});
  const engine = planeScene(material, 'editing');
  transformPlane(engine);
  const render = new Render(engine, {...planeOptions, maxSamples: 1});
  const create = GPUDevice.prototype.createComputePipelineAsync;
  const bind = GPUComputePassEncoder.prototype.setPipeline;
  const queued = new Set<GPUComputePipeline>();
  let mains = 0, pending = 0, dispatches = 0;
  GPUDevice.prototype.createComputePipelineAsync = async function (descriptor) {
    const entry = descriptor.compute.entryPoint;
    if (descriptor.label === 'Ray Trace' && entry === 'main') mains++;
    pending++;
    try {
      const pipeline = await create.call(this, descriptor);
      if (entry === 'graphPass') queued.add(pipeline);
      return pipeline;
    } finally { pending--; }
  };
  GPUComputePassEncoder.prototype.setPipeline = function (pipeline) {
    if (queued.has(pipeline)) dispatches++;
    bind.call(this, pipeline);
  };
  const pause = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
  try {
    await engine.init();
    const original = await capturePlane(engine, render);
    if (dispatches) throw Error('First graph frame used the queue');
    const start = performance.now();
    let idle = start;
    while (performance.now() - idle < 500) {
      await pause(50);
      if (!queued.size || pending) idle = performance.now();
      if (idle - start > 60000) throw Error('Editing queue did not warm up');
    }
    const warmed = mains, initialEvaluators = queued.size;
    for (let i = 1; i <= 12; i++) {
      graph.setNode({id: 'n' + i, category: 'add', type: 'float',
        inputs: {in1: {connection: {node: 'n' + (i - 1)}}, in2: {value: .01}}});
      graph.setTerminalInput('specularRoughness', {node: 'n' + i});
      const prior = dispatches;
      await capturePlane(engine, render);
      if (dispatches === prior) throw Error('Structure edit skipped the queue');
    }
    if (queued.size !== initialEvaluators) throw Error('Scalar offsets did not reuse the warmed evaluator');
    const edited = await capturePlane(engine, render);
    graph.setNode({id: 'gain', category: 'multiply', type: 'float',
      inputs: {in1: {connection: {node: 'n12'}}, in2: {value: .25}}});
    graph.setTerminalInput('specularRoughness', {node: 'gain'});
    const scaled = await capturePlane(engine, render);
    if (queued.size !== initialEvaluators || !scaled.some((v, i) => v !== edited[i]))
      throw Error('Trailing gain did not reuse the offset evaluator');
    graph.setInput('gain', 'in2', {value: 1});
    if (!(await capturePlane(engine, render)).every((v, i) => v === edited[i]))
      throw Error('Restoring the gain changed HDR');
    material.bevelSize = .02;
    await capturePlane(engine, render);
    material.bevelSize = 0;
    material.displacementScale = .05;
    material.displacementMap = new Texture({width: 1, height: 1, data: new Uint8Array([128, 128, 128, 255])});
    await capturePlane(engine, render);
    material.displacementMap = undefined;
    if (!(await capturePlane(engine, render)).every((v, i) => v === edited[i]))
      throw Error('Removing displacement changed the restored surface');
    material.graph = uvGraph;
    const beforeUv = dispatches;
    const uv = await capturePlane(engine, render);
    if (beforeUv === dispatches || !uv.every((v, i) => v === expected[i])) throw Error('Queued UV interpolation changed HDR');
    material.uvProjection = 'triplanar';
    const mapped = await capturePlane(engine, render);
    if (!mapped.every((v, i) => v === projected[i]) || mapped.every((v, i) => v === uv[i]))
      throw Error('Queued projection lost the local hit position');
    material.uvProjection = 'none';
    material.graph = new MaterialGraph({nodes: [
      {id: 't', category: 'tangent', type: 'vector3'},
      {id: 'x', category: 'extract', type: 'float', inputs: {in: {type: 'vector3', connection: {node: 't'}}, index: {type: 'integer', value: 0}}}
    ], terminal: {specularRoughness: {node: 'x'}}});
    const beforeFrame = dispatches;
    await capturePlane(engine, render);
    if (beforeFrame === dispatches) throw Error('Tangent edit skipped the queue');
    material.graph = graph;
    // The warmed editing queue serves both targets without specializing
    // a new main for the edited graph or the viewport.
    await checkViewportSwitch(engine, render, await capturePlane(engine, render, 4));
    await pause(2200);
    await capturePlane(engine, render);
    graph.setTerminalInput('specularRoughness', {node: 'n0'});
    const prior = dispatches;
    const restored = await capturePlane(engine, render);
    if (mains !== warmed || dispatches !== prior || !original.every((v, i) => v === restored[i]))
      throw Error(`Editing or undo missed the cached pipelines (${mains - warmed} new mains)`);
    return {edits: 12, newMains: mains - warmed, graphs: queued.size};
  } finally {
    GPUDevice.prototype.createComputePipelineAsync = create;
    GPUComputePassEncoder.prototype.setPipeline = bind;
    render.dispose();
    engine.dispose();
  }
}

async function checkInlineEdits() {
  const graph = new MaterialGraph({
    nodes: [
      {id: 'level', category: 'constant', type: 'float', inputs: {value: {value: .25}}},
      {id: 'coverage', category: 'constant', type: 'float', inputs: {value: {value: 1}}},
      {id: 'red', category: 'constant', type: 'color3', inputs: {value: {value: [1, 0, 0]}}}
    ],
    terminal: {emissionColor: {node: 'red'}, emissionLuminance: {node: 'level'}, opacity: {node: 'coverage'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph, unlit: true}), 'inline');
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const first = await capturePlane(engine, render, 4);
    graph.setInput('level', 'value', {value: 1});
    const bright = await capturePlane(engine, render, 4);
    if (!bright.every((v, i) => i % 4 === 3 || v === (i % 4 === 0 ? 1 : 0)) ||
        !first.some((v, i) => i % 4 === 0 && v < bright[i])) throw Error('Missing inline emission');
    graph.setInput('coverage', 'value', {value: 0});
    const hidden = await capturePlane(engine, render, 4);
    if (hidden.some((v, i) => i % 4 === 0 && v !== 0)) throw Error('Missing inline opacity');
    graph.setInput('coverage', 'value', {value: 1});
    graph.setInput('level', 'value', {value: .25});
    const restored = await capturePlane(engine, render, 4);
    if (!first.every((v, i) => v === restored[i])) throw Error('Inline scalar undo changed HDR');
    return {pixels: first.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkScalarEdits() {
  const graph = new MaterialGraph({
    nodes: [{id: 'rough', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'rough'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph}));
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const before = await capturePlane(engine, render);
    graph.setNode({id: 'scale', category: 'multiply', type: 'float',
      inputs: {in1: {connection: {node: 'rough'}}, in2: {value: .1}}});
    graph.setTerminalInput('specularRoughness', {node: 'scale'});
    const scaled = await capturePlane(engine, render);
    if (!before.some((v, i) => v !== scaled[i])) throw Error('Scalar gain edit had no effect');
    graph.setInput('scale', 'in2', {value: 1});
    const unity = await capturePlane(engine, render);
    graph.setTerminalInput('specularRoughness', {node: 'rough'});
    const restored = await capturePlane(engine, render);
    if (!before.every((v, i) => v === unity[i] && v === restored[i])) throw Error('Scalar gain did not restore HDR');
    return {pixels: before.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkWeightOutputs() {
  const graph = new MaterialGraph({
    nodes: [{id: 'v', category: 'constant', type: 'float', inputs: {value: {value: .35}}}],
    terminal: {specularRoughness: {node: 'v'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph}));
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const original = await capturePlane(engine, render);
    let last = original;
    for (const name of ['specularWeight', 'baseWeight'] as const) {
      graph.setTerminalInput(name, {node: 'v'});
      const next = await capturePlane(engine, render);
      if (!next.some((v, i) => v !== last[i])) throw Error('Missing queued output ' + name);
      last = next;
    }
    graph.setTerminal({specularRoughness: {node: 'v'}});
    const restored = await capturePlane(engine, render);
    if (!original.every((v, i) => v === restored[i])) throw Error('Stale queue weight after undo');
    return {pixels: original.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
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
  async function capture(material: OpenPBRMaterial, x: number, y: number, queued: boolean) {
    const plane = createPlaneGeometry(1, 1, 'vertical');
    const data = new Float32Array(plane.vertexCount * 3);
    for (let i = 0; i < data.length; i += 3) data.set([x, y, 0], i);
    plane.tangent = new GeometryAttribute(data, 3);
    engine.scene = {meshes: [new Mesh(plane, material)], lights: [light]};
    if (queued) includeSecondGraph(engine);
    engine.update();
    await render.converge({samples: 4, timeoutMs: 10000});
    return (await render.readPixels('hdr')).data.slice();
  }
  try {
    await engine.init();
    for (const mode of ['plain', 'inline', 'queued']) {
      const queued = mode === 'queued';
      const material = new OpenPBRMaterial({
        baseMetalness: 1, specularRoughness: .4, specularAnisotropy: .64, graph: mode === 'plain' ? undefined : graph
      });
      const reference = await capture(material, 1, 0, queued);
      const fallback = await capture(material, 0, 0, queued);
      const rotated = await capture(material, 0, 1, queued);
      if (!reference.every((v, i) => Number.isFinite(v) && v === fallback[i]) ||
          !rotated.every(Number.isFinite) || !rotated.some((v, i) => Math.abs(v - reference[i]) > .1)) {
        throw Error(`Anisotropic tangent mismatch (${mode})`);
      }
    }
    return {pixels: 48 * 48};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

async function checkPipelines(exercise: () => Promise<{pixels: number}>, expected: {
  mains: number; guides: number; orders: number; graphs?: number;
} = {mains: 1, guides: 0, orders: 0}) {
  const original = GPUDevice.prototype.createComputePipelineAsync;
  let mains = 0, graphs = 0, guides = 0, orders = 0;
  GPUDevice.prototype.createComputePipelineAsync = function (descriptor) {
    if (descriptor.label === 'Ray Trace' && descriptor.compute.entryPoint === 'main') mains++;
    if (descriptor.compute.entryPoint === 'graphPass') graphs++;
    if (descriptor.compute.entryPoint === 'pairedGuide') guides++;
    if (descriptor.compute.entryPoint === 'orderHits') orders++;
    return original.call(this, descriptor);
  };
  try {
    const result = await exercise();
    if (mains !== expected.mains || graphs !== (expected.graphs ?? 1) || guides !== expected.guides || orders !== expected.orders) {
      throw Error(JSON.stringify({mains, graphs, guides, orders}));
    }
    return {mains, graphs, guides, orders, ...result};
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
  includeSecondGraph(engine);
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
  includeSecondGraph(engine);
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

// A resumed ray at the same distance must skip the transparent source,
// accept the next instance and stop before the red surface behind it.
async function checkCoincidentLayers() {
  const graph = new MaterialGraph({
    nodes: [{id: 'noise', category: 'noise3d', type: 'float'}],
    terminal: {specularRoughness: {node: 'noise'}}
  });
  const engine = planeScene(new OpenPBRMaterial({graph, alphaMode: 'blend', opacity: 0}));
  const plane = createPlaneGeometry(1, 1, 'vertical');
  const green = new Mesh(plane, new OpenPBRMaterial({unlit: true, emissionColor: [0, 1, 0], emissionLuminance: 1}));
  const red = new Mesh(plane, new OpenPBRMaterial({unlit: true, emissionColor: [1, 0, 0], emissionLuminance: 1}));
  red.position = [0, 0, -1];
  engine.scene!.meshes.push(green, red);
  const render = new Render(engine, planeOptions);
  try {
    await engine.init();
    const hdr = await capturePlane(engine, render, 4);
    for (let i = 0; i < hdr.length; i += 4) {
      if (hdr[i] !== 0 || hdr[i + 1] < .99 || hdr[i + 2] !== 0) {
        throw Error(`Wrong coincident surface at ${i / 4}: ${hdr.slice(i, i + 3)}`);
      }
    }
    return {pixels: hdr.length / 4};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// Null sheets consume primary queries independently of the scattering budget.
// A short queue used to discard the frame and compile a second trace pipeline.
async function checkLayers(framed: boolean) {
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
  const receiverGraph = framed ? new MaterialGraph({
    nodes: [{id: 'tint', category: 'constant', type: 'color3', inputs: {value: {type: 'color3', value: [0, .5, 1]}}}],
    terminal: {baseColor: {node: 'tint'}}
  }) : graph;
  const receiver = new Mesh(plane, new OpenPBRMaterial({
    graph: receiverGraph, baseColor: [0, .5, 1], specularAnisotropy: framed ? .2 : 0, specularAnisotropyRotation: .3
  }));
  engine.scene = {
    meshes: [...sheets, receiver], lights: [new DirectionalLight({intensity: 2})],
    volumes: [{bounds: {min: [-2, -2, -2], max: [2, 2, 2]}, density: 0.1}]
  };
  const render = new Render(engine, {width: 160, height: 90, bounces: 4, samplingPattern: 'sobol', maxSamples: 4});
  if (!framed) includeSecondGraph(engine);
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
    // Null sheets advance the surface query only. The camera-to-receiver
    // segment used for volume guides must still start at the original camera origin.
    const before = (await render.readPixels('albedo')).data.slice();
    for (const sheet of sheets) sheet.position = [10, 0, 0];
    await capturePlane(engine, render, 4);
    const after = (await render.readPixels('albedo')).data;
    if (!before.every((v, i) => v === after[i])) throw Error('Null sheets shortened the volume guide segment');
    return {pixels: render.width * render.height};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// A transmitted beauty ray misses every graph. Its reflected guide needs
// a fresh ticket. A reflected beauty ray can hand off its existing slot.
async function checkQueuedGuides(sorted: boolean) {
  const ior = 1.5;
  const engine = planeScene(new OpenPBRMaterial({thinWalled: true, specularIor: ior,
    transmissionWeight: 1, specularRoughness: 0}));
  const geometry = createPlaneGeometry(4, 4, 'vertical');
  const blue = new Mesh(geometry, new OpenPBRMaterial({baseColor: [0, 0, 1], specularWeight: 0}));
  const red = new Mesh(geometry, new OpenPBRMaterial({doubleSided: true, specularWeight: 0,
    graph: new MaterialGraph({
      nodes: [
        {id: 'red', category: 'constant', type: 'color3', inputs: {value: {value: [1, 0, 0]}}},
        {id: 'n', category: 'constant', type: 'vector3', inputs: {value: {value: [0, 0, 1]}}}
      ],
      terminal: {baseColor: {node: 'red'}, coatNormal: {node: 'n'}}
    })}));
  blue.position = [0, 0, -1];
  red.position = [0, 0, 4];
  const scene = engine.scene!;
  scene.meshes.push(blue, red);
  if (sorted) {
    // Include four distinct programs without changing the visible geometry.
    for (const field of ['baseWeight', 'specularWeight', 'specularRoughness'] as const) {
      const mesh = new Mesh(geometry, new OpenPBRMaterial({graph: new MaterialGraph({
        nodes: [{id: 'v', category: 'constant', type: 'float', inputs: {value: {value: .5}}}],
        terminal: {[field]: {node: 'v'}}
      })}));
      mesh.position = [10, 0, 0];
      scene.meshes.push(mesh);
    }
  }
  const render = new Render(engine, {...planeOptions, width: 33, height: 31, batchSamples: true});
  if (!sorted) includeSecondGraph(engine);
  try {
    await engine.init();
    if (!sorted) await checkFullFrameGuide(engine.device!, red.materials[0]);
    const reference = await capturePlane(engine, render, 4);
    await render.setDenoiser({type: 'custom', oidnGuides: true, denoiser: {
      async denoise({device, color, output, width, height}) {
        const encoder = device.createCommandEncoder();
        encoder.copyBufferToBuffer(color, 0, output, 0, width * height * 16);
        device.queue.submit([encoder.finish()]);
      }
    }});
    const fresnel = ((ior - 1) / (ior + 1)) ** 2;
    const reflection = 2 * fresnel / (1 + fresnel);
    const share = Math.sqrt(reflection) / (Math.sqrt(reflection) + Math.sqrt(1 - reflection));
    for (const samples of [1, 4]) {
      const frame = await capturePlane(engine, render, samples);
      if (samples === 4 && !frame.every((v, i) => v === reference[i])) throw Error('Paired guide changed beauty');
      const {data} = await render.readPixels('albedo');
      for (let i = 0; i < data.length; i += 4) {
        if (!(Math.abs(data[i] - share) < .001 && Math.abs(data[i + 2] - (1 - share)) < .001)) {
          throw Error('Wrong guide at pixel ' + i / 4 + ': ' + data.slice(i, i + 4));
        }
      }
    }
    if (!sorted) {
      await render.setDenoiser(null);
      await checkViewportSwitch(engine, render, reference);
    }
    return {pixels: render.width * render.height};
  } finally {
    render.dispose();
    engine.dispose();
  }
}

// The first temporal sequence can add receiver projection to the trace.
// A second switch in either direction must reuse the prepared pipelines.
async function checkViewportSwitch(engine: Engine, render: Render, reference: Float32Array) {
  const temporal = new TemporalDenoiser(engine, {type: 'custom', denoiser: {
    reset() {},
    denoise(_, {device, output}) {
      device.queue.writeTexture({texture: output}, new Float32Array(output.width * output.height * 4),
        {bytesPerRow: output.width * 16}, {width: output.width, height: output.height});
    }
  }});
  try {
    for (let i = 0; i < 2; i++) {
      const sequence = temporal.begin(render);
      try {
        const hdr = await capturePlane(engine, render);
        const frame = await sequence.push();
        const {data} = await frame.readPixels('accumulated');
        if (!hdr.every((v, j) => v === data[j])) throw Error('Temporal guides changed beauty');
      } finally {
        sequence.dispose();
      }
      const restored = await capturePlane(engine, render, 4);
      if (!restored.every((v, j) => v === reference[j])) throw Error('Viewport switch changed beauty');
    }
  } finally {
    temporal.dispose();
  }
}
