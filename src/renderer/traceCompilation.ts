import {WGPU_SCENE_FEATURE_BITS} from './WGPUSceneFeatures.js';
import {MATERIAL_TEXTURE_FEATURE_BITS} from './materialTextureSlots.js';
import {ALL_MATERIAL_SHADER_CAPABILITIES, LIGHT_SHADER_CAPABILITIES} from './shaderCapabilities.js';
import type {TraceContinuation, MaterialStages} from './volumeContinuation.js';
import type {GraphPlan} from './materialGraph/state.js';
import type {SceneEnvironmentCache} from './sceneLightChanges.js';
import type {ShaderCapabilities} from './shaderCapabilities.js';
import {GraphCompileCalibration, GraphCompileClock, graphCompilerBackend, nextGraphCompile} from './shaderCompilePolicy.js';
import type {ShaderCompilationDiagnostics} from './RenderingPipeline.js';
import type {WGPUShaderCache} from './WGPUShaderCache.js';

/**
 * WebGPU errors are Web IDL objects and are not required to inherit from the
 * JavaScript Error class. In particular, GPUValidationError exposes a useful
 * `message` while String(error) may only return "[object GPUValidationError]".
 */
export function getWebGPUErrorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === 'string') return error;
  if (error && typeof error === 'object' && 'message' in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === 'string' && message.length > 0) return message;
  }
  return String(error);
}

export function joinWebGPUErrors(...errors: unknown[]) {
  return [
    ...new Set(
      errors
        .filter((error) => error != null)
        .map(getWebGPUErrorMessage)
        .filter(Boolean)
    )
  ].join('\n');
}

export function isWebGPUPipelineSpecializationFailure(...errors: unknown[]) {
  return errors.some((error) =>
    /(?:compute )?library failed creation/i.test(
      getWebGPUErrorMessage(error)
    )
  );
}

// Compile speed and compile overlap are properties of the device, shared by its passes.
const deviceCompileProfiles = new WeakMap<GPUDevice, {calibration: GraphCompileCalibration; clock: GraphCompileClock}>();
export function deviceCompileProfile(device: GPUDevice) {
  let profile = deviceCompileProfiles.get(device);
  if (!profile) deviceCompileProfiles.set(device, profile = {calibration: new GraphCompileCalibration(graphCompilerBackend()), clock: new GraphCompileClock()});
  return profile;
}

export function shaderCompilationNow() {
  return typeof performance === 'undefined' ? Date.now() : performance.now();
}

export function traceDiagnostics(split: boolean): ShaderCompilationDiagnostics {
  const stages = [['Ray Trace', 'main']];
  if (split) stages.push(['Paired Guide', 'pairedGuide']);
  return {
    status: 'compiling', sourceBytes: 0, sourceLines: 0, pipelineCount: stages.length,
    completedPipelineCount: 0, sourceGenerationTimeMs: 0, moduleCreationTimeMs: 0,
    modules: [], maximumConcurrentPipelineCount: stages.length, peakConcurrentPipelineCount: 0,
    pipelines: stages.map(([label, entryPoint]) => ({label, entryPoint, firstFrameRequired: true, status: 'compiling'}))
  };
}

// Submit both requests synchronously in the validation scope. Only the slowest
// entry point gates the first dispatch. Keep using the same module and layout.
export function requestTracePipelines(cache: WGPUShaderCache, layout: GPUPipelineLayout, compute: GPUProgrammableStage,
  diagnostics: ShaderCompilationDiagnostics, start: number) {
  return Promise.all(diagnostics.pipelines.map(async (stage, i) => {
    const started = i ? shaderCompilationNow() - start : 0;
    stage.startedAtMs = started;
    stage.concurrentCompilationCount = i + 1;
    diagnostics.peakConcurrentPipelineCount = i + 1;
    try {
      const pipeline = await cache.createComputePipelineAsync({
        label: stage.label, layout, compute: {...compute, entryPoint: stage.entryPoint}
      });
      stage.status = 'ready';
      diagnostics.completedPipelineCount++;
      return pipeline;
    } catch (e) {
      stage.error = getWebGPUErrorMessage(e);
      stage.status = 'failed';
      throw e;
    } finally {
      stage.endedAtMs = shaderCompilationNow() - start;
      stage.durationMs = stage.endedAtMs - started;
    }
  }));
}

// A new graph evaluator leaves all entry points in the trace module intact.
const queryStages = new WeakMap<GPUComputePipeline, GPUProgrammableStage>();
export function traceQueryStage(trace: GPUComputePipeline, stage: GPUProgrammableStage) {
  const cached = queryStages.get(trace);
  if (cached) return cached;
  queryStages.set(trace, stage);
  return stage;
}

// A graph key can contain the complete graph. Keep the original strings
// separate so each poll can compare them without escaping them as JSON.
export interface TraceInputs {
  graph: string;
  shader: string;
  settings: string;
}
export function sameTraceInputs(previous: TraceInputs | undefined, next: TraceInputs) {
  return previous?.graph === next.graph && previous.shader === next.shader && previous.settings === next.settings;
}

/** One compiled shader configuration. Its compilation task owns all of these fields. */
export interface TraceVariant {
  idlePrefetch?: 'unused' | 'adopted';
  editingFamily?: string;
  material?: MaterialStages;
  surfacePipeline?: GPUComputePipeline;
  guidePipeline?: GPUComputePipeline;
  continuation?: TraceContinuation;
  graphKey: string;
  graphRevision: number;
  fallbackSignature: string;
  status: 'pending' | 'ready' | 'failed';
  settled: Promise<void>;
  capabilities: ShaderCapabilities;
  structureKey: string;
  diagnostics: ShaderCompilationDiagnostics;
  pipeline?: GPUComputePipeline;
  depthCompute?: GPUProgrammableStage;
  lightEmitter?: GPUComputePipeline;
  photonEmitter?: GPUComputePipeline;
  error?: unknown;
}
export interface TraceRequest {
  hasDisplacement: boolean;
  inlineGraph?: boolean;
  /** Editing pipelines serve both targets. Lean pipelines only capture for viewport renders. */
  viewportCapture: boolean;
  world?: SceneEnvironmentCache['world']; worldKey?: string;
  /** An accepted editing family may add scene bevel after calibration changes. */
  editingFamily?: string;
  constants: Record<string, boolean | number>; hasAlpha: boolean; hasSceneAlpha: boolean; defineCode: string;
  pipelineConstantsKeys: string[]; structureKey: string; capabilities: ShaderCapabilities; baseSignature: string;
  continuation?: TraceContinuation; lightTree: boolean;
  signature: string; graphPlan: GraphPlan; fallbackSignature: string; blasLayoutMask: number;
  captureReflections: boolean; runtimeVertexLayout?: boolean;
}

/** Structure flags the editing variant enables. Each only adds code that per-material data
 * gates, so scenes without the feature render the same through it. */
const EDITING_STRUCTURE = {HAS_MEDIUM: true, USE_UV1: true, USE_ANISOTROPY_DIRECTIONS: true, USE_COAT_NORMAL_FRAMES: true};
/** With the universal graph interpreter or queued fixed graphs the editing variant also
 * enables alpha (coverage is per-material data) and tangent frames whenever available.
 * Without them these stay out: on slow compilers they cost more compile time than they save. */
export const editingStructure = (universal: boolean, geometry?: {tangent?: unknown}, queued = false) => universal || queued ?
  {...EDITING_STRUCTURE, HAS_ALPHA: true, HAS_ALPHA_MASK: true, HAS_ALPHA_BLEND: true, USE_TANGENT: geometry?.tangent != null} : EDITING_STRUCTURE;
const EDITING_SCENE_CAPABILITIES = WGPU_SCENE_FEATURE_BITS.HAS_COAT | WGPU_SCENE_FEATURE_BITS.HAS_FUZZ |
  WGPU_SCENE_FEATURE_BITS.HAS_THIN_FILM | WGPU_SCENE_FEATURE_BITS.HAS_SUBSURFACE;
const UNIVERSAL_TEXTURE_CAPABILITIES = Object.values(MATERIAL_TEXTURE_FEATURE_BITS).reduce((bits, bit) => bits | bit, 0);
export const editingShaderCapabilities = (required: ShaderCapabilities, universal: boolean, queued = false): ShaderCapabilities => ({
  SCENE_CAPABILITIES: required.SCENE_CAPABILITIES | EDITING_SCENE_CAPABILITIES |
    (universal || queued ? WGPU_SCENE_FEATURE_BITS.HAS_SHADOW_CATCHER : 0) |
    (universal ? UNIVERSAL_TEXTURE_CAPABILITIES : 0),
  MATERIAL_CAPABILITIES: required.MATERIAL_CAPABILITIES | ALL_MATERIAL_SHADER_CAPABILITIES,
  // Graph emission and interactive edits add emissive triangles to light sampling.
  LIGHT_CAPABILITIES: required.LIGHT_CAPABILITIES | (universal || queued ? LIGHT_SHADER_CAPABILITIES.emissive : 0)
});

// Ordering only depends on the queue layout and lane mapping. Graph edits
// with the same mapping can reuse both ordering pipelines and the trace.
export function requestMaterialPipelines(
  cache: Pick<WGPUShaderCache, 'createShaderModule' | 'createComputePipelineAsync'>,
  layout: GPUPipelineLayout, trace: GPUShaderModule, source: string, direct = false
) {
  const label = 'Deferred graphs';
  const graph = cache.createShaderModule({label, code: source});
  const stages = direct ? ['graphPass'] : ['countHits', 'orderHits', 'graphPass'];
  return Promise.all(stages.map(entryPoint =>
    cache.createComputePipelineAsync({label, layout, compute: {entryPoint, module: entryPoint === 'graphPass' ? graph : trace}})));
}

type CompileRole = import('./shaderCompilePolicy.js').GraphCompileRole;
type TraceJob = {
  role: CompileRole;
  run: () => Promise<void>;
  release: () => void;
  variant?: TraceVariant;
  discard?: () => void;
};
const MAX_QUEUED_COMPILES = 4;
const EDIT_RESERVED_COMPILES = 1;

// All pipeline requests share admission and priority. An optional surface
// pipeline has no cache entry of its own and never blocks its parent's readiness.
export class TraceCompileQueue {
  private jobs: TraceJob[] = [];
  private active = 0;
  private disposed = false;

  constructor(private idleSlots: () => number = () => 0) {}

  get pending() { return this.active + this.jobs.length; }
  ready(running: number) { return this.active === running && !this.jobs.length; }

  submit(role: CompileRole, run: TraceJob['run'], variant?: TraceVariant, discard?: () => void) {
    if (this.disposed) return Promise.resolve();
    const settled = new Promise<void>(release => {
      const job = {role, run, release, variant, discard};
      if (variant) this.jobs.push(job);
      else this.jobs.unshift(job);
    });
    if (this.jobs.length > MAX_QUEUED_COMPILES) {
      const background = this.jobs.findIndex(job => job.role !== 'edit');
      const [obsolete] = this.jobs.splice(Math.max(background, 0), 1);
      obsolete.discard?.();
      obsolete.release();
    }
    this.pump();
    return settled;
  }

  prioritize(variant: TraceVariant) {
    const index = this.jobs.findIndex(job => job.variant === variant);
    if (index < 0) return;
    const [job] = this.jobs.splice(index, 1);
    job.role = 'edit';
    this.jobs.push(job);
    this.pump();
  }

  private pump() {
    // Only admitted idle requests expand the budget. Always reserve an edit slot.
    const limit = Math.max(1, this.idleSlots()) + EDIT_RESERVED_COMPILES;
    for (;;) {
      const index = nextGraphCompile(this.jobs, this.active, limit, EDIT_RESERVED_COMPILES);
      if (index < 0) return;
      const [job] = this.jobs.splice(index, 1);
      this.active++;
      void job.run().finally(() => {
        this.active--;
        job.release();
        this.pump();
      });
    }
  }

  dispose() {
    this.disposed = true;
    for (const job of this.jobs.splice(0)) job.release();
  }
}
