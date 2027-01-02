import {Camera, DirectionalLight, Engine, MaterialGraph, Mesh, OpenPBRMaterial, Render, createPlaneGeometry} from '../../src/main.js';

// Independent center rays, jittered AOV rays and picking all need the
// receiver's graph after rejecting a different graph on a nearer sheet.
export async function run() {
  const engine = new Engine({backend: 'webgpu', canvas: document.createElement('canvas'), shaderPrefetch: 'off'});
  const camera = new Camera({projection: 'orthographic', left: -.5, right: .5, bottom: -.5, top: .5});
  camera.position = [0, 0, 3];
  engine.camera = camera;
  const plane = createPlaneGeometry(2, 2, 'vertical');
  const cover = new MaterialGraph({
    nodes: [{id: 'coverage', category: 'constant', type: 'float', inputs: {value: {value: 0}}}],
    terminal: {opacity: {node: 'coverage'}}
  });
  const surface = new MaterialGraph({
    nodes: [{id: 'rough', category: 'constant', type: 'float', inputs: {value: {value: .25}}}],
    terminal: {specularRoughness: {node: 'rough'}}
  });
  const front = new Mesh(plane, new OpenPBRMaterial({graph: cover, alphaMode: 'mask', alphaCutoff: .5, specularRoughness: .75}));
  front.position = [0, 0, 1];
  const back = new Mesh(plane, new OpenPBRMaterial({graph: surface}));
  front.aovId = 8;
  back.aovId = 19;
  engine.scene = {meshes: [front, back], lights: [new DirectionalLight({intensity: 2})]};
  const render = new Render(engine, {width: 37, height: 19, samplingPattern: 'sobol', maxSamples: 4,
    aovs: ['roughness', 'id', 'depth', 'centerDepth'], aovSamples: 4});
  const errors: string[] = [];
  const pipelines: string[] = [];
  const api = GPUDevice.prototype, create = api.createComputePipelineAsync;
  api.createComputePipelineAsync = function(d) {
    const entry = d.compute.entryPoint;
    if (entry && (d.label === 'Ray Trace' || ['graphPass', 'aovTrace', 'aovTraceCenter', 'depthQuery', 'pairedGuide'].includes(entry)))
      pipelines.push(entry);
    return create.call(this, d);
  };
  engine.on('error', error => errors.push(error.message));
  try {
    await engine.init();
    const check = async (visible: Mesh, depth: number, roughness: number) => {
      engine.update();
      render.restart();
      await render.converge({samples: 4, timeoutMs: 30000});
      const samples = await engine.readDepthSamples({x: .5, y: .5, size: .1});
      if (samples?.length !== 49 || samples.some(d => Math.abs(d - depth) > 1e-5)) throw Error('Wrong depth grid ' + samples);
      for (const [kind, expected] of [['id', visible.aovId], ['depth', depth], ['centerDepth', depth], ['roughness', roughness]] as const) {
        const {data} = await render.readPixels(kind);
        if (data.length !== render.width * render.height * 4) throw Error('Missing ' + kind);
        for (let i = 0; i < data.length; i += 4)
          if (!(Math.abs(data[i] - expected) < .001)) throw Error(kind + ' received ' + data[i] + ' expected ' + expected);
      }
      if (errors.length) throw Error(errors.join('\n'));
      return (await render.readPixels('hdr')).data.slice();
    };
    const before = await check(back, 3, .25);
    for (const name of ['graphPass', 'aovTrace', 'aovTraceCenter', 'depthQuery'])
      if (!pipelines.includes(name)) throw Error('Missing ' + name);
    pipelines.length = 0;
    surface.setNode({id: 'scale', category: 'multiply', type: 'float',
      inputs: {in1: {connection: {node: 'rough'}}, in2: {value: 2}}});
    surface.setTerminalInput('specularRoughness', {node: 'scale'});
    await check(back, 3, .5);
    surface.setTerminalInput('specularRoughness', {node: 'rough'});
    cover.setInput('coverage', 'value', {value: 1});
    await check(front, 2, .75);
    cover.setInput('coverage', 'value', {value: 0});
    const after = await check(back, 3, .25);
    if (!after.every((v, i) => v === before[i])) throw Error('Restoring coverage changed HDR');
    if (pipelines.join() !== 'graphPass') throw Error('Fixed graph edit compiled ' + pipelines.join(', '));
    return {pixels: before.length / 4, pipelines};
  } finally {
    api.createComputePipelineAsync = create;
    render.dispose();
    engine.dispose();
  }
}
