import {TraceCompileQueue} from '../../src/renderer/traceCompilation.js';
import {MaterialPrefetch, type ShaderPrefetch} from '../../src/renderer/materialPrefetch';
import {loadMaterialGraphRuntime} from '../../src/renderer/materialGraph/lazy';
await loadMaterialGraphRuntime();
import {afterEach, describe, expect, it, vi} from 'vitest';
import WGPURayTracePass, {makeRayTraceUniform} from '../../src/renderer/WGPURayTracePass';
import {WGPUShaderCache} from '../../src/renderer/WGPUShaderCache';
import {WGPUShaderCapabilities} from '../../src/renderer/WGPUShaderCapabilities';
import {WGPU_SCENE_FEATURE_BITS} from '../../src/renderer/WGPUSceneFeatures';
import MaterialGraph from '../../src/scene/MaterialGraph';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial';
import {createPlaneGeometry} from '../../src/util/commonGeometry';
import Mesh from '../../src/scene/Mesh';
import {GraphCompileCalibration, type GraphCompilerBackend} from '../../src/renderer/shaderCompilePolicy.js';
import {ALL_LIGHT_SHADER_CAPABILITIES, LIGHT_SHADER_CAPABILITIES} from '../../src/renderer/shaderCapabilities';
import {EDITING_MAP_CAPACITY} from '../../src/renderer/wgpuEditingVariant';

const pipeline = () => ({getBindGroupLayout: () => ({})}) as unknown as GPUComputePipeline;
const flush = async () => { for (let i = 0; i < 12; i++) await Promise.resolve(); };

function fixture(shaderPrefetch: ShaderPrefetch, backend: GraphCompilerBackend = 'unknown', options: {runtimeLayout?: boolean; lobeFirst?: boolean} = {}) {
  const {runtimeLayout: runtimeVertexLayout = backend !== 'unknown', lobeFirst: lobeVariantFirst = false} = options;
  const completions: (() => void)[] = [];
  let failing = false;
  const compile = vi.fn(() => new Promise<GPUComputePipeline>((resolve, reject) =>
    completions.push(() => failing ? reject(new Error('Compilation failed')) : resolve(pipeline()))));
  const constants: Record<string, number | boolean> = {
    NUM_MAPS: 20, TLAS_STACK_SIZE: 8, BLAS_STACK_SIZE: 32, NUM_UNIFORM_LIGHTS: 64, SAMPLING_PATTERN: 0
  };
  // Count trace compiles on a device without enough bindings for a material queue.
  const device = {limits: {maxStorageBuffersPerShaderStage: 8}, queue: {onSubmittedWorkDone: async () => {}}, createShaderModule: () => ({getCompilationInfo: async () => ({messages: []})}),
    createBindGroupLayout: () => ({}), createPipelineLayout: () => ({}),
    createComputePipelineAsync: compile, pushErrorScope() {}, popErrorScope: async () => null} as unknown as GPUDevice;
  const pass = Object.create(WGPURayTracePass.prototype) as any;
  Object.assign(pass, {_device: device, _shaderCache: new WGPUShaderCache(device), _rtUniform: makeRayTraceUniform(runtimeVertexLayout), _lobeVariantFirst: lobeVariantFirst, shaderPrefetch,
    _pendingGeometryUpdates: new Set(), _dirtyColorMeshes: new Set(), _traceVariants: new Map(), _compiles: new TraceCompileQueue(() => pass._materialPrefetch?.inFlight ?? 0), _failedPrefetch: new Set(), _traceModules: new Map(), _targetTransport: new WeakMap(),
    _constants: constants,
    _blasLayoutMask: 1, _causticKey: '', _lightTracing: false, _photonMapping: false, _alphaBlendStrategy: 'stochastic', _bakePipelineConstants: true,
    _shaderCapabilities: new WGPUShaderCapabilities(), _bevelSamples: 8, _hasDisplacement: false,
    _updateBindGroups: () => {pass._rayTraceBindGroups = [];},
    _meshes: [new Mesh(createPlaneGeometry(), new OpenPBRMaterial())], _analyticLights: [], _emissiveTriangles: [], _targetOutputs: new Map(), _width: 16, _height: 16});
  pass.graphs.calibration = new GraphCompileCalibration(backend);
  const target = {};
  const trace = () => {
    pass.useTarget(target);
    pass.setQuality({bounces: 3, bevel: false, dispersionWavelengths: 1, directLightCandidates: 1, caustics: {photonMapping: false, lightTracing: false}});
    pass.updatePipeline();
    return pass.isCompilingShader() ? 'waiting' : pass.isPipelineReady() ? 'sampling' : 'stuck';
  };
  const complete = async () => { completions.splice(0).forEach(done => done()); await flush(); };
  return {pass, compile, trace, constants, complete, fail: (value: boolean) => { failing = value; }};
}

function observePrefetch() {
  let scheduler!: MaterialPrefetch;
  const prepare = MaterialPrefetch.prototype.prepare;
  vi.spyOn(MaterialPrefetch.prototype, 'prepare').mockImplementation(function (this: MaterialPrefetch, job) {
    scheduler = this;
    prepare.call(this, job);
  });
  return () => scheduler.finish();
}

const thinFilm = WGPU_SCENE_FEATURE_BITS.HAS_THIN_FILM;

describe('editing shader prefetch', () => {
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it('leaves prefetch to the scheduler when a fixed scene arrives before warmup', () => {
    const {pass, compile} = fixture('editing', 'metal');
    const graph = new MaterialGraph({nodes: [{id: 'n', category: 'noise3d', type: 'float'}], terminal: {specularRoughness: {node: 'n'}}});
    pass.graphs.request([new OpenPBRMaterial({graph})]);
    pass.startEditingPrefetch();
    expect(compile).not.toHaveBeenCalled();
  });

  it('starts before a scene pipeline and reuses the pending/ready kernel across scene changes', async () => {
    const {pass, compile, trace, complete} = fixture('editing', 'metal');
    pass.startEditingPrefetch();
    pass.startEditingPrefetch();
    expect(compile).toHaveBeenCalledTimes(1);
    expect(pass._activeVariant).toBeUndefined();
    const request = pass._editingRequest;
    const editing = pass._traceVariants.get(request.signature);
    expect(editing.status).toBe('pending');
    expect(request.constants.NUM_MAPS).toBe(EDITING_MAP_CAPACITY);
    expect(request.constants.LIGHT_CAPABILITIES).toBe(ALL_LIGHT_SHADER_CAPABILITIES);
    expect(request.constants.HAS_SHADOW_CATCHER).toBe(true);
    expect(request.constants.HAS_BEVEL).toBe(false);
    // Calibration can exceed the budget while this request is still compiling.
    pass.graphs.calibration.speed = 20;
    expect(trace()).toBe('waiting');
    expect(compile).toHaveBeenCalledTimes(2); // First frame can compile alongside prefetch.
    expect(pass._editingRequest.signature).toBe(request.signature);
    await complete(); trace();
    Object.assign(pass._constants, {NUM_MAPS: 220, TLAS_STACK_SIZE: 32, BLAS_STACK_SIZE: 64,
      HAS_THIN_FILM: true, USE_ENVMAP: true, LIGHT_CAPABILITIES: 127, NUM_DIFFUSE_MAPS: 100,
      NUM_UDIM_MAPS: 7, USE_UDIM_MAPS: true, USE_MATERIALX_NORMAL_MAPS: true, HAS_SHADOW_CATCHER: true, HAS_BEVEL: false,
      MATERIALINDEX_OFF: 9000, NORMAL_FLOAT: true, HAS_VERTEX_TANGENT: true});
    pass._preparedMeshData = {geometry: {tangent: {}}};
    pass._hasDisplacement = true;
    expect(trace()).toBe('sampling');
    expect(pass._editingRequest.signature).toBe(request.signature);
    expect(pass._activeVariant).toBe(editing);
    expect(compile).toHaveBeenCalledTimes(2);
    pass.startEditingPrefetch();
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it.each(['d3d12', 'metal'] as const)('compiles a compatible editing variant when bevel first appears (%s)', async compileBackend => {
    const {pass, trace, complete, compile} = fixture('editing', compileBackend);
    pass.startEditingPrefetch(); trace(); await complete(); trace();
    const original = pass._editingRequest;
    expect(pass._traceVariants.get(original.signature).status).toBe('ready');
    pass.graphs.calibration.speed = 20;
    pass._constants.HAS_BEVEL = true;
    expect(trace()).toBe('waiting');
    const bevel = pass._editingRequest;
    expect(bevel.signature).not.toBe(original.signature);
    expect(bevel.constants.HAS_BEVEL).toBe(true);
    for (let frame = 0; frame < 4; frame++) { await complete(); trace(); }
    expect(trace()).toBe('sampling');
    expect(pass._traceVariants.get(bevel.signature).status).toBe('ready');
    const count = compile.mock.calls.length;
    pass._constants.HAS_BEVEL = false;
    expect(trace()).toBe('sampling');
    expect(pass._editingRequest.signature).toBe(original.signature);
    expect(compile).toHaveBeenCalledTimes(count);
  });

  it('does not install a pending kernel with missing bevel support', async () => {
    const {pass, trace, complete} = fixture('editing', 'd3d12');
    pass.startEditingPrefetch(); trace();
    const old = pass._editingRequest;
    pass._constants.HAS_BEVEL = true;
    expect(trace()).toBe('waiting');
    const bevel = pass._editingRequest;
    pass.graphs.calibration.speed = 20;
    expect(bevel.signature).not.toBe(old.signature);
    for (let frame = 0; frame < 6; frame++) { await complete(); trace(); }
    expect(trace()).toBe('sampling');
    expect(pass._traceVariants.get(bevel.signature).status).toBe('ready');
    expect(JSON.parse(pass._activeVariant.structureKey).constants).toContainEqual(['HAS_BEVEL', true]);
  });

  it('uses a different request when atlas capacity or transport/geometry support is exceeded', async () => {
    const {pass, trace, complete} = fixture('editing', 'metal');
    pass.startEditingPrefetch(); trace(); await complete(); trace();
    const editing = pass._editingRequest;
    pass._constants.NUM_MAPS = EDITING_MAP_CAPACITY + 10;
    expect(trace()).toBe('waiting');
    expect(pass._editingRequest.signature).not.toBe(editing.signature);
    expect(pass._editingRequest.constants.NUM_MAPS).toBe(EDITING_MAP_CAPACITY + 10);
    pass._constants.NUM_MAPS = 20;
    const plan = editing.graphPlan;
    for (const [key, value] of [['BEVEL_SAMPLES', 16], ['SPECTRAL', true]] as const) {
      const previous = pass._constants[key];
      pass._constants[key] = value;
      expect(pass._traceRequest(true, plan, '').signature).not.toBe(editing.signature);
      pass._constants[key] = previous;
    }
    pass._blasLayoutMask = 2;
    const wide = pass._traceRequest(true, plan, '');
    expect(wide.blasLayoutMask).toBe(3);
    pass._blasLayoutMask = 3; // Static wide BLAS plus dynamic BVH2 uses the same kernel.
    expect(pass._traceRequest(true, plan, '').signature).toBe(wide.signature);
  });

  it('installs the prefetched variant for a lobe edit, then returns to the lean variant', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {pass, compile, trace, complete} = fixture('editing');
    expect(trace()).toBe('waiting');
    await complete();
    expect(trace()).toBe('sampling');
    // The editing variant compiles in the background while the lean one samples.
    expect(compile).toHaveBeenCalledTimes(2);
    await complete();
    // A thin-film edit renders at once through the editing variant.
    pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('sampling');
    expect(compile).toHaveBeenCalledTimes(2);
    expect(pass._activeVariant.capabilities.SCENE_CAPABILITIES & thinFilm).toBe(thinFilm);
    expect(JSON.parse(pass._activeVariant.structureKey).constants).toContainEqual(['HAS_MEDIUM', true]);
    // Once the scene has settled, the lean variant compiles and replaces it.
    now = 1000; trace();
    expect(compile).toHaveBeenCalledTimes(2);
    now = 3000; trace();
    expect(compile).toHaveBeenCalledTimes(3);
    await complete();
    trace(); trace();
    expect(JSON.parse(pass._activeVariant.structureKey).constants).not.toContainEqual(['HAS_MEDIUM', true]);
    expect(pass._activeVariant.capabilities.SCENE_CAPABILITIES & thinFilm).toBe(thinFilm);
  });

  it('adds graph features to the editing variant only with the universal interpreter', async () => {
    const editing = async (compileBackend?: 'metal') => {
      const {pass, trace, complete} = fixture('editing', compileBackend, {runtimeLayout: false});
      trace(); await complete(); trace();
      return pass._editingRequest;
    };
    // The fake device's unknown backend predicts the universal compile over the ceiling:
    // the editing variant is the lobe-only one.
    const lobes = await editing();
    expect(lobes.graphPlan.shape?.universal).toBeFalsy();
    expect(lobes.constants.HAS_ALPHA).toBeFalsy();
    expect(lobes.constants.LIGHT_CAPABILITIES & LIGHT_SHADER_CAPABILITIES.emissive).toBe(0);
    const universal = await editing('metal');
    expect(universal.graphPlan.shape?.universal).toBe(true);
    expect(universal.constants.HAS_ALPHA).toBe(true);
    expect(universal.constants.LIGHT_CAPABILITIES & LIGHT_SHADER_CAPABILITIES.emissive).toBe(LIGHT_SHADER_CAPABILITIES.emissive);
  });

  it.each([['idle', false, false], ['editing', false, false], ['editing', true, true], ['editing', true, false]] as const)('warms edits in %s mode (runtime layout %s, editing ready first %s)', async (mode, runtimeLayout, editingFirst) => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const finish = observePrefetch();
    const {pass, trace, compile, complete, constants} = fixture(mode, runtimeLayout ? 'metal' : 'unknown');
    Object.assign(constants, {SPECTRAL: false, HAS_ALPHA: false, HAS_MEDIUM: false, HAS_BEVEL: false});
    if (editingFirst) pass.startEditingPrefetch();
    else expect(trace()).toBe('waiting');
    await complete();
    expect(trace()).toBe('sampling');
    const firstCount = compile.mock.calls.length;
    await complete();
    const count = compile.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(compile).toHaveBeenCalledTimes(count);
    // Signal completion without encoding GPU commands in this test.
    finish();
    for (let n = 0; n < 32; n++) {
      await vi.runAllTimersAsync();
      await complete();
    }
    const prepared = compile.mock.calls.length;
    expect(prepared).toBeGreaterThan(count);
    // Primary editing variant plus bevel and spectral complements.
    if (runtimeLayout) expect(prepared - firstCount).toBeLessThanOrEqual(3);
    // A single commit can disable one feature and enable another.
    constants.HAS_SHADOW_CATCHER = true;
    expect(trace()).toBe('sampling');
    constants.HAS_SHADOW_CATCHER = false;
    constants.LIGHT_CAPABILITIES = LIGHT_SHADER_CAPABILITIES.emissive;
    expect(trace()).toBe('sampling');
    constants.LIGHT_CAPABILITIES = 0;
    expect(trace()).toBe('sampling');
    for (const flag of ['HAS_COAT', 'HAS_FUZZ', 'HAS_THIN_FILM', 'SPECTRAL', 'HAS_BEVEL', 'HAS_SHADOW_CATCHER']) {
      constants[flag] = true;
      expect(trace(), flag).toBe('sampling');
      constants[flag] = false;
      expect(trace(), flag + ' undo').toBe('sampling');
    }
    expect(compile).toHaveBeenCalledTimes(prepared);
  });

  it('starts a foreground edit while all four idle compiles are pending', async () => {
    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'performance']});
    const finish = observePrefetch();
    const {trace, compile, constants, complete} = fixture('idle');
    expect(trace()).toBe('waiting');
    await complete();
    expect(trace()).toBe('sampling');
    const count = compile.mock.calls.length;
    finish();
    await vi.advanceTimersByTimeAsync(400);
    expect(compile).toHaveBeenCalledTimes(count + 4);
    Object.assign(constants, {HAS_BEVEL: true, SPECTRAL: true});
    expect(trace()).toBe('waiting');
    expect(compile).toHaveBeenCalledTimes(count + 5);
    await complete();
    expect(trace()).toBe('sampling');
    await vi.advanceTimersByTimeAsync(6000);
    expect(compile).toHaveBeenCalledTimes(count + 5);
  });

  it('compiles nothing extra when off', async () => {
    const {pass, compile, trace, complete} = fixture('off');
    const editingPlan = vi.spyOn(pass.graphs, 'editingPlan');
    trace(); await complete();
    expect(trace()).toBe('sampling');
    expect(compile).toHaveBeenCalledTimes(1);
    expect(editingPlan).not.toHaveBeenCalled();
    pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('waiting');
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it('reuses an editing pipeline across compact-layout and displacement changes', async () => {
    const {pass, compile, trace, complete} = fixture('editing', 'metal', {lobeFirst: true});
    trace(); await complete(); trace(); await complete();
    trace(); // The universal compile starts after the lobe fallback is ready.
    pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('sampling');
    const lobes = pass._activeVariant;
    expect(lobes.graphKey).not.toBe(pass._editingRequest.graphPlan.shape.shaderKey);
    await complete(); trace();
    const editing = pass._traceVariants.get(pass._editingRequest.signature);
    expect(editing.status).toBe('ready');
    pass.graphs.calibration.speed = 20;
    Object.assign(pass._constants, {ATTR_STRIDE: 9, NORMAL_OFF: 3, UV_OFF: 6, UV1_OFF: 6,
      COLOR_OFF: 8, TANGENT_OFF: 8, MATERIALINDEX_OFF: 9000, HAS_VERTEX_UV: true,
      HAS_VERTEX_TANGENT: true, NORMAL_FLOAT: true, USE_TANGENT: true});
    pass._preparedMeshData = {geometry: {tangent: {}}};
    pass._hasDisplacement = true;
    expect(trace()).toBe('sampling');
    expect(pass._activeVariant).toBe(editing);
    expect(compile).toHaveBeenCalledTimes(3);
    expect(Array.from(pass._rtUniform.vertexLayout)).toEqual([9, 3, 6, 6, 8, 8, 9000, 19]);
  });

  it('compiles the universal variant directly where the lobe variant is not prepared first', async () => {
    const {pass, compile, trace, complete} = fixture('editing', 'metal');
    trace(); await complete(); trace(); await complete(); trace();
    expect(compile).toHaveBeenCalledTimes(2);
    const editing = pass._traceVariants.get(pass._editingRequest.signature);
    expect(editing.status).toBe('ready');
    expect(pass._editingRequest.graphPlan.shape?.universal).toBe(true);
    pass._constants.HAS_VERTEX_TANGENT = true;
    pass._hasDisplacement = true;
    expect(trace()).toBe('sampling');
    expect(pass._activeVariant).toBe(editing);
    expect(compile).toHaveBeenCalledTimes(2);
  });

  it('does not retry a failed background compile', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const {pass, compile, trace, complete, fail} = fixture('editing');
    trace(); await complete();
    expect(trace()).toBe('sampling');
    expect(compile).toHaveBeenCalledTimes(2);
    // The editing variant fails; sampling continues and it is not compiled again.
    fail(true); await complete();
    for (let frame = 0; frame < 4; frame++) { expect(trace()).toBe('sampling'); await complete(); }
    expect(compile).toHaveBeenCalledTimes(2);
    // An edit it would have covered compiles its own variant; the failed one stays skipped.
    fail(false); pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('waiting');
    await complete();
    for (let frame = 0; frame < 4; frame++) { expect(trace()).toBe('sampling'); await complete(); }
    expect(compile).toHaveBeenCalledTimes(3);
  });

  it('does not retry a failed lean compile while the editing variant serves', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const {pass, compile, trace, complete, fail} = fixture('editing');
    trace(); await complete(); trace(); await complete();
    pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('sampling');
    now = 3000; trace();
    expect(compile).toHaveBeenCalledTimes(3);
    fail(true); await complete();
    for (let frame = 0; frame < 4; frame++) { now += 3000; expect(trace()).toBe('sampling'); await complete(); }
    expect(compile).toHaveBeenCalledTimes(3);
    expect(pass._activeVariant.capabilities.SCENE_CAPABILITIES & thinFilm).toBe(thinFilm);
  });

  it('drops the lean request when an edit returns to a compiled variant', async () => {
    let now = 0;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    const {pass, compile, trace, complete} = fixture('editing');
    trace(); await complete(); trace(); await complete();
    const lean = pass._activeVariant;
    pass._constants.HAS_THIN_FILM = true;
    expect(trace()).toBe('sampling');
    pass._constants.HAS_THIN_FILM = false;
    expect(trace()).toBe('sampling');
    expect(pass._activeVariant).toBe(lean);
    // The thin-film lean variant is no longer needed and never compiles.
    for (let frame = 0; frame < 4; frame++) { now += 3000; trace(); await complete(); }
    expect(compile).toHaveBeenCalledTimes(2);
  });
});
