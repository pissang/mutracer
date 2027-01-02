import {WebEngine} from '../../viewer/src/engine/WebEngine';
import {MATERIALX_SAMPLES, materialXSampleFiles} from '../../viewer/src/engine/materialxSamples';
import {setSettings, useViewer, type TreeNode} from '../../viewer/src/store';

function ceramic(nodes: TreeNode[]): string | undefined {
  for (const node of nodes) {
    if (node.name === 'Ceramic') return node.materials[0].id;
    const id = ceramic(node.children);
    if (id) return id;
  }
}

// Measure from the panel's import call, including the first graph on an untextured
// sphere. A graph can settle long before its display AOVs or first sample are ready.
export async function run() {
  const host = document.createElement('div');
  host.style.cssText = 'width:480px;height:270px';
  const canvas = host.appendChild(document.createElement('canvas'));
  document.body.appendChild(host);
  const errors: string[] = [], pipelines: string[] = [];
  let pending = 0, lastCompile = performance.now(), firstSample = 0;
  const record = ({label, compute}: GPUComputePipelineDescriptor) => {
    const entry = compute.entryPoint;
    if (entry && (label === 'Ray Trace' || ['pairedGuide', 'graphPass', 'countHits', 'orderHits', 'aovTrace', 'aovTraceCenter', 'depthQuery'].includes(entry))) {
      pipelines.push(entry);
      lastCompile = performance.now();
    }
  };
  // Record indirect dispatches, not just the existence of a compiled shader.
  const tracePipelines = new WeakSet<GPUComputePipeline>(), traces = new Set<GPUComputePipeline>();
  const graphPipelines = new WeakSet<GPUComputePipeline>();
  const current = new WeakMap<GPUComputePassEncoder, GPUComputePipeline>();
  const beauty = new Set<GPUComputePipeline>(), queries = new Set<GPUComputePipeline>();
  const pass = GPUComputePassEncoder.prototype;
  const set = pass.setPipeline, indirect = pass.dispatchWorkgroupsIndirect;
  pass.setPipeline = function(pipeline) {
    if (this.label === 'Path trace' && tracePipelines.has(pipeline)) traces.add(pipeline);
    current.set(this, pipeline);
    set.call(this, pipeline);
  };
  pass.dispatchWorkgroupsIndirect = function(buffer, offset) {
    const pipeline = current.get(this);
    if (pipeline && graphPipelines.has(pipeline)) {
      if (this.label === 'Path trace') beauty.add(pipeline);
      if (this.label === 'AOV') queries.add(pipeline);
    }
    indirect.call(this, buffer, offset);
  };
  const track = (d: GPUComputePipelineDescriptor, pipeline: GPUComputePipeline) => {
    if (d.label === 'Ray Trace' && d.compute.entryPoint === 'main') tracePipelines.add(pipeline);
    if (d.compute.entryPoint === 'graphPass') graphPipelines.add(pipeline);
    return pipeline;
  };
  const api = GPUDevice.prototype;
  const asyncCreate = api.createComputePipelineAsync, create = api.createComputePipeline;
  api.createComputePipeline = function(d) { record(d); return track(d, create.call(this, d)); };
  api.createComputePipelineAsync = async function(d) {
    record(d);
    pending++;
    try { return track(d, await asyncCreate.call(this, d)); }
    finally { pending--; lastCompile = performance.now(); }
  };
  const frame = () => new Promise(requestAnimationFrame);
  const state = useViewer.getState;
  async function until(done: () => boolean, label: string) {
    const start = performance.now();
    while (!done()) {
      if (errors.length) throw Error(errors.join('\n'));
      if (performance.now() - start > 60000) throw Error(label + ' timed out');
      await frame();
    }
  }
  let viewer: WebEngine | undefined;
  try {
    setSettings({maxSamples: 4, autoFocus: false, autoRotate: false, fStop: 0, envId: 'sky',
      previewEnabled: true, temporalPreview: false, denoise: true}, {record: false});
    viewer = new WebEngine(canvas);
    viewer.on('error', error => errors.push(error.message));
    viewer.on('sample', () => { firstSample ||= performance.now(); });
    await viewer.loadPreset('spheres');
    const finished = () => state().stats.phase === 'finished' && state().stats.samples > 0;
    await until(() => !state().loading && !state().envLoading && !state().oidnLoading && finished(), 'spheres');
    const target = ceramic(state().tree);
    if (!target || !pipelines.includes('main')) throw Error('Missing WebGPU fixture');
    // A fast scene can finish before the interactive preview has run once.
    firstSample = 0;
    viewer.setMaterialValues(target, {coatWeight: .4});
    await until(() => firstSample > 0 && finished() && !pending && performance.now() - lastCompile > 2500, 'editing prefetch');
    if (!pipelines.includes('aovTrace')) throw Error('Missing display AOVs');
    const warmup = pipelines.splice(0);
    traces.clear();
    const timings = [];
    let previous: Float32Array | undefined, original: Float32Array | undefined;
    let revision = (await viewer.waitForMaterialGraphs()).state.revision;
    for (const sample of [...MATERIALX_SAMPLES, MATERIALX_SAMPLES[0]]) {
      beauty.clear(); queries.clear();
      const start = performance.now();
      firstSample = 0;
      if (!await viewer.importMaterialX(target, materialXSampleFiles(sample))) throw Error(sample.id);
      const imported = performance.now();
      // Texture and displacement uploads may defer the scene commit by several frames.
      let graph;
      do {
        await frame();
        graph = await viewer.waitForMaterialGraphs();
        if (performance.now() - start > 60000) throw Error(sample.id + ' commit timed out');
      } while (graph.state.revision <= revision);
      if (graph.outcome !== 'settled' || graph.state.installedRevision !== graph.state.revision ||
          graph.state.topologyCount !== 1 || graph.state.diagnostics.length) throw Error(sample.id + ' graph did not install');
      revision = graph.state.revision;
      await until(() => firstSample > 0 && finished(), sample.id);
      const finishedMs = performance.now() - start;
      if (!queries.size || [...queries].some(p => !beauty.has(p))) throw Error(sample.id + ' did not share graphPass across beauty and AOV');
      const pixels = (await viewer.readPixels('hdr')).data;
      if (!(pixels instanceof Float32Array) || !pixels.length || !pixels.every(Number.isFinite)) throw Error(sample.id + ' invalid HDR');
      if (previous && pixels.every((v, i) => v === previous![i])) throw Error(sample.id + ' stale HDR');
      if (sample === MATERIALX_SAMPLES[0] && original && pixels.some((v, i) => v !== original![i])) throw Error('Restored HDR changed');
      previous = pixels.slice();
      original ??= previous;
      timings.push({id: sample.id, importMs: imported - start, firstSampleMs: firstSample - start, finishedMs, sharedEvaluators: queries.size});
      if (pipelines.length) throw Error(sample.id + ' recompiled ' + pipelines.join(', '));
    }
    // The panel exercises both ordinary surfaces and displaced geometry.
    if (traces.size !== 2) throw Error('Expected both warmed trace pipelines, got ' + traces.size);
    // A delayed lean upgrade would cause the same hitch after pausing an edit.
    await new Promise(resolve => setTimeout(resolve, 2500));
    if (pipelines.length || errors.length) throw Error([...pipelines, ...errors].join(', '));
    return {warmup, timings, pipelines};
  } finally {
    pass.setPipeline = set;
    pass.dispatchWorkgroupsIndirect = indirect;
    api.createComputePipelineAsync = asyncCreate;
    api.createComputePipeline = create;
    viewer?.dispose();
    host.remove();
  }
}
