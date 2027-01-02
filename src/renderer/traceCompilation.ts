import {WGPU_SCENE_FEATURE_BITS} from './WGPUSceneFeatures.js';
import {MATERIAL_TEXTURE_FEATURE_BITS} from './materialTextureSlots.js';
import {ALL_MATERIAL_SHADER_CAPABILITIES, LIGHT_SHADER_CAPABILITIES} from './shaderCapabilities.js';
import type {TraceContinuation, MaterialStages} from './volumeContinuation.js';
import type {GraphPlan} from './materialGraph/state.js';
import type {SceneEnvironmentCache} from './sceneLightChanges.js';
import type {ShaderCapabilities} from './shaderCapabilities.js';
import {GraphCompileCalibration, GraphCompileClock, graphCompilerBackend} from './shaderCompilePolicy.js';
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

// AOV and depth queries have no saved beauty hit. Only build their inline
// module on first use. Deferred beauty variants always bake their constants.
export function traceQueryStage(cache: Pick<WGPUShaderCache, 'createShaderModule'>, source: () => string): GPUProgrammableStage {
  let module: GPUShaderModule | undefined;
  return {get module() {
    return module ??= cache.createShaderModule({label: 'Trace queries', code: source()});
  }};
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
  material?: MaterialStages;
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
export type TraceJob = {variant: TraceVariant; signature: string; role: CompileRole; run: () => Promise<void>; release: () => void};
const MAX_QUEUED_COMPILES = 4;

export function boundTraceJobs(jobs: TraceJob[], variants: Map<string, TraceVariant>) {
  if (jobs.length > MAX_QUEUED_COMPILES) {
    // A dropped variant stays pending, because a render that still wants it
    // replaces it with a new request on its next frame. Background work goes first.
    const background = jobs.findIndex((job) => job.role !== 'edit');
    const obsolete = jobs.splice(background >= 0 ? background : 0, 1)[0];
    if (variants.get(obsolete.signature) === obsolete.variant) variants.delete(obsolete.signature);
    obsolete.release();
  }
}

/** Moves a queued variant to the front of its class; a background variant an edit now needs becomes an edit. */
export function prioritizeTraceJob(jobs: TraceJob[], variant: TraceVariant, role: CompileRole) {
  const index = jobs.findIndex((job) => job.variant === variant);
  if (index < 0) return false;
  const [job] = jobs.splice(index, 1);
  if (role === 'edit') job.role = 'edit';
  jobs.push(job);
  return true;
}
