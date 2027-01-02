import {graphShaderKey} from './materialGraph/plan.js';
import {loadMaterialGraphRuntime, type GraphState} from './materialGraph/lazy.js';
import {scheduleFrame} from '../util/frame.js';
import {generatedTangentLayout} from './compactVertices.js';
import {LIGHT_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES, type ShaderCapabilities} from './shaderCapabilities.js';
import type {TraceRequest, TraceVariant} from './traceCompilation.js';

type Constants = Record<string, number | boolean>;
export type ShaderPrefetch = 'off' | 'idle' | 'editing';

// Each candidate is a possible next scene, never a union of speculative
// features. The ordinary request builder still chooses the exact shader,
// queue layout and compatible retained capabilities for that scene.
export function* materialEdits(scene: Constants, options: {graphs?: readonly unknown[]} = {}): Generator<Constants> {
  const {transmission, thinWalled} = MATERIAL_SHADER_CAPABILITIES;
  const mask = Number(scene.MATERIAL_CAPABILITIES ?? 0);
  const glass = {MATERIAL_CAPABILITIES: mask | transmission};
  const solid = {MATERIAL_CAPABILITIES: mask & ~transmission};
  const coat = {HAS_COAT: true, HAS_FUZZ: true};
  const alpha = {HAS_ALPHA: true, HAS_ALPHA_BLEND: true};
  const scatter = {HAS_SUBSURFACE: true, HAS_MEDIUM: true};
  const layout = generatedTangentLayout(scene);
  const tangent = !!(layout.HAS_VERTEX_TANGENT || scene.HAS_VERTEX_TANGENT);
  const frames = {...layout, USE_TANGENT: tangent};
  const film = {...coat, HAS_THIN_FILM: true};
  const directions = {...frames, USE_ANISOTROPY_DIRECTIONS: true};
  // Graph anisotropy always selects the direction-aware frame, including
  // zero rotation. Mixed scenes still need the plain OpenPBR tangent path.
  const graphOnly = options.graphs?.length && options.graphs.every(Boolean);
  const changes: Constants[] = [
    mask & transmission ? solid : glass,
    scene.HAS_COAT || scene.HAS_FUZZ ? {HAS_COAT: false, HAS_FUZZ: false} : coat,
    {SPECTRAL: !scene.SPECTRAL},
    {HAS_THIN_FILM: !scene.HAS_THIN_FILM},
    {MATERIAL_CAPABILITIES: mask ^ thinWalled},
    scene.HAS_SUBSURFACE ? {HAS_SUBSURFACE: false, HAS_MEDIUM: false} : scatter,
    scene.HAS_ALPHA ? {HAS_ALPHA: false, HAS_ALPHA_BLEND: false, HAS_ALPHA_MASK: false} : alpha,
    {...glass, SPECTRAL: true},
    film,
    {HAS_BEVEL: !scene.HAS_BEVEL},
    {HAS_SHADOW_CATCHER: !scene.HAS_SHADOW_CATCHER},
    {LIGHT_CAPABILITIES: Number(scene.LIGHT_CAPABILITIES ?? 0) | LIGHT_SHADER_CAPABILITIES.emissive},
    ...(graphOnly ? [directions] : [frames, directions]),
    // Generated tangents remain resident after undo.
    {...layout, USE_TANGENT: false},
    {HAS_ALPHA: true, HAS_ALPHA_MASK: true, HAS_ALPHA_BLEND: false}
  ];
  for (const change of changes) yield {...scene, ...change};
}

// Minimal set of editing-variant complements to prewarm in Web editor mode.
// The primary editing variant already covers surface lobes, alpha, shadow catcher,
// emissive, and (with runtimeVertexLayout) tangent-layout changes; only enabling
// bevel or spectral transport requires distinct kernels.
export function* editingPrefetchEdits(scene: Constants, options: {runtimeVertexLayout?: boolean} = {}): Generator<Constants> {
  if (!scene.HAS_BEVEL) yield {...scene, HAS_BEVEL: true};
  if (!scene.SPECTRAL) yield {...scene, SPECTRAL: true};
  if (!options.runtimeVertexLayout) {
    const layout = generatedTangentLayout(scene);
    if (layout.HAS_VERTEX_TANGENT) yield {...scene, ...layout, USE_TANGENT: true};
  }
}

type Variants = ReadonlyMap<string, TraceVariant>;

export function canPrefetch({signature}: TraceRequest, variants: Variants, failed: ReadonlySet<string>) {
  return !variants.has(signature) && !failed.has(signature);
}
type GraphPlan = TraceRequest['graphPlan'];

// Reuse an accepted universal compiler family across bevel changes, even
// when a subsequent calibration would put a new compile over budget.
export function editingInterpreter(graphs: GraphState, variants: Variants, request: (plan: GraphPlan) => TraceRequest) {
  let candidate: TraceRequest | undefined;
  const accepted = (plan: GraphPlan) => {
    candidate = request(plan);
    const {signature, editingFamily} = candidate;
    if (variants.has(signature)) return variants.get(signature)!.status !== 'failed';
    if (editingFamily) for (const variant of variants.values()) {
      if (variant.editingFamily === editingFamily && variant.status !== 'failed') return true;
    }
    return false;
  };
  const plan = graphs.editingPlan(variants.size ? accepted : undefined);
  return plan && (candidate ?? request(plan));
}

// A fixed graph only benefits from the larger editing kernel when a
// compatible trace is resident. A new evaluator can reuse its main.
export function selectEditingTrace(lean: TraceRequest, editing: TraceRequest, variants: Variants,
  fallback?: TraceRequest) {
  const ready = (r: TraceRequest) => variants.get(r.signature)?.status === 'ready';
  if (ready(lean) || editing.signature === lean.signature) return {chosen: lean};
  const universal = editing.graphPlan.shape?.universal;
  if (lean.graphPlan.shape?.fixed) {
    const status = variants.get(editing.signature)?.status;
    if (status === 'failed') return {chosen: lean};
    if (status) return {chosen: editing};
    // The first frame can still use the lean shader. Warm the open
    // evaluator in the background even if the scene arrived with a graph.
    if (universal) return {chosen: lean};
    for (const variant of variants.values()) {
      if (variant.status === 'ready' && variant.material && variant.editingFamily === editing.baseSignature)
        return {chosen: editing};
    }
    return {chosen: lean};
  }
  const covers = (r: TraceRequest) => graphShaderKey(r.graphPlan) === graphShaderKey(lean.graphPlan);
  const serving = ready(editing) && (universal || covers(editing)) ? editing :
    fallback && ready(fallback) && covers(fallback) ? fallback : undefined;
  return serving ? {chosen: serving, leanRequest: {...lean, since: performance.now()}} : {chosen: lean};
}

export function editingPrefetchPlan(mode: ShaderPrefetch, graph: GraphPlan, scene: Constants,
  options: {runtimeVertexLayout: boolean; chosenIsLean: boolean; editingRequest?: TraceRequest}) {
  const {editingRequest, chosenIsLean, runtimeVertexLayout} = options;
  const shape = editingRequest?.graphPlan.shape;
  const editing = mode === 'editing' && !!(shape?.fixed || shape?.universal);
  const plan = editing && graph.key ? editingRequest!.graphPlan : graph;
  const first = chosenIsLean ? editingRequest : undefined;
  // Edits using the shared queue need no speculative kernels of their own.
  const candidates = editing && !chosenIsLean && graph.shape?.fixed ? [] :
    editing ? editingPrefetchEdits({...scene}, {runtimeVertexLayout}) : materialEdits({...scene}, {graphs: graph.graphs});
  return {editing, plan, first, candidates, parallelism: editing ? 2 : undefined};
}

const variantLimit = 32;
const idleParallelism = 4;
const followUpLimit = 2;
// Pipeline creation front-loads work on the driver thread. Space out
// submissions so a frame resuming mid-prefetch need not wait behind a burst.
const launchSpacing = 80;

// Give an immediately supplied scene one submission interval to select its
// fixed graph queue before warming the universal interpreter.
// Scene requests still start their own preparation without waiting.
export function scheduleEditingPrefetch(start: () => void) {
  // Fetch the compiler immediately so the first render can share the
  // import. The graph state handles retries and reports demand failures.
  void loadMaterialGraphRuntime().catch(() => {});
  const timer = setTimeout(start, launchSpacing);
  return () => clearTimeout(timer);
}

export function trimTraceVariants(variants: Map<string, TraceVariant>, active?: TraceVariant, editing?: string) {
  // Never evict a previously used pipeline for speculative work.
  for (const speculative of [true, false]) {
    for (const [key, entry] of variants) {
      if (variants.size <= variantLimit) return;
      if ((entry.idlePrefetch === 'unused') === speculative && entry.status !== 'pending' && entry !== active && key !== editing) {
        variants.delete(key);
      }
    }
  }
}

interface Preparation {
  source?: TraceVariant;
  queue: GPUQueue;
  ready(inFlight: number): boolean;
  candidates: Iterable<Constants>;
  first?: TraceRequest;
  displacement?(enabled: boolean): TraceRequest;
  parallelism?: number;
  request(scene: Constants): TraceRequest;
  variants: Map<string, TraceVariant>;
  failed: Set<string>;
  start(request: TraceRequest): TraceVariant;
}

// Finish the current scene's specialization or shared editing shader first.
// Otherwise a busy compiler at the final frame defers that work until undo.
function* requests(job: Preparation) {
  if (job.first) {
    yield job.first;
    // Displaced hits retain the complete shading frame. Warm the alternate
    // trace and its matching evaluator before a map is added or removed.
    if (job.displacement && job.first.graphPlan.shape?.fixed)
      yield job.displacement(!job.first.hasDisplacement);
  }
  for (const scene of job.candidates) yield job.request(scene);
}

// Refill free slots without waiting for the slowest compile. Wait for
// both an idle main thread and a drained GPU queue. A new frame postpones
// the remaining work, even if a driver request cannot be cancelled.
export class MaterialPrefetch {
  // Unlike the current job's running count, this includes uncancellable
  // requests from a previous scene until they release their slots.
  private pending = 0;
  get inFlight() { return this.pending; }

  // A render can revisit the same pipeline on restart or undo. Keep no
  // strong references to evicted variants or their GPU resources.
  private readonly completed = new WeakSet<TraceVariant>();
  private finished?: object;
  private cancelFrame?: () => void;
  private cancel?: () => void;
  private resume?: () => void;

  // A direct switch between two lobes can otherwise grow the last shader
  // even when the exact next one is ready. Only use resident matches.
  prepared(variants: ReadonlyMap<string, TraceVariant>, structure: string, required: ShaderCapabilities) {
    for (const variant of variants.values()) {
      if (variant.idlePrefetch !== 'unused' || variant.status !== 'ready' || variant.structureKey !== structure) continue;
      const caps = variant.capabilities;
      if (caps.SCENE_CAPABILITIES === required.SCENE_CAPABILITIES &&
          caps.MATERIAL_CAPABILITIES === required.MATERIAL_CAPABILITIES &&
          caps.LIGHT_CAPABILITIES === required.LIGHT_CAPABILITIES) return caps;
    }
  }

  frame() {
    this.finished = undefined;
    this.cancelFrame?.();
    this.cancelFrame = undefined;
  }

  finish(offline = false) {
    if (!this.resume || this.cancelFrame || this.finished) return;
    // Give presentation and a subsequent render a chance to claim the device.
    // This also coalesces back-to-back converge calls in the same frame.
    const start = () => {
      this.cancelFrame = undefined;
      this.finished = {};
      this.resume?.();
    };
    // Offline callers can read back an image before starting the next
    // frame. Allow one dispatch interval for that handoff.
    if (offline) {
      const timer = setTimeout(start, launchSpacing);
      this.cancelFrame = () => clearTimeout(timer);
    } else this.cancelFrame = scheduleFrame(start);
  }

  stop() {
    this.frame();
    this.cancel?.();
    this.cancel = this.resume = undefined;
  }

  prepare(job: Preparation) {
    this.stop();
    const anchor = () => job.source ?? (job.first && job.variants.get(job.first.signature));
    const source = anchor();
    if (source && this.completed.has(source)) return;
    const followUp = !!source?.idlePrefetch;
    const needed = new Set<string>();
    const candidates = requests(job);
    let stopped = false;
    let scheduled = false;
    let running = 0;
    let launched = 0;
    let nextLaunch = followUp ? performance.now() + launchSpacing : 0;
    let timer: ReturnType<typeof setTimeout>;
    let idle: number | undefined;
    this.cancel = () => {
      stopped = true;
      clearTimeout(timer);
      if (idle !== undefined) cancelIdleCallback(idle);
    };
    const concurrency = job.parallelism ?? idleParallelism;
    const schedule = () => {
      if (stopped || scheduled || !this.finished || running >= concurrency) return;
      scheduled = true;
      const remaining = nextLaunch - performance.now();
      if (remaining > 0 || !job.ready(running)) {
        timer = setTimeout(retry, remaining > 0 ? remaining : launchSpacing);
        return;
      }
      const next = () => {
        idle = undefined;
        const completion = this.finished;
        if (!completion) return retry();
        if (!stopped) void job.queue.onSubmittedWorkDone().then(() => {
          if (completion !== this.finished) return retry();
          advance();
        }).catch(() => { if (!stopped) this.stop(); });
      };
      if (typeof requestIdleCallback === 'function') idle = requestIdleCallback(next);
      else timer = setTimeout(next, 0);
    };
    const retry = () => {
      scheduled = false;
      schedule();
    };
    const compile = (request: TraceRequest) => {
      this.pending++;
      running++;
      const release = () => {
        this.pending--;
        running--;
      };
      try {
        const variant = job.start(request);
        // A deferred editing request has the same lifetime as an eager one.
        // Only speculative alternatives are first in line for eviction.
        if (request !== job.first) variant.idlePrefetch = 'unused';
        void variant.settled.then(() => {
          release();
          // Concurrent completions release their slots in the same turn.
          queueMicrotask(schedule);
        });
      } catch (error) {
        release();
        throw error;
      }
    };
    const complete = () => {
      const variant = anchor();
      if (variant) this.completed.add(variant);
      this.stop();
    };
    const advance = () => {
      if (stopped) return;
      if (!this.finished || !job.ready(running)) return retry();
      scheduled = false;
      for (;;) {
        const candidate = candidates.next();
        if (candidate.done) return complete();
        const request = candidate.value;
        needed.add(request.signature);
        if (!canPrefetch(request, job.variants, job.failed)) continue;
        if (job.variants.size >= variantLimit) {
          if (followUp) break;
          const stale = Array.from(job.variants).find(([key, v]) =>
            v.idlePrefetch === 'unused' && v.status !== 'pending' && !needed.has(key));
          if (!stale) break;
          job.variants.delete(stale[0]);
        }
        compile(request);
        launched++;
        if (followUp && launched >= followUpLimit) return complete();
        nextLaunch = performance.now() + launchSpacing;
        if (running < concurrency) schedule();
        return;
      }
      this.stop();
    };
    this.resume = schedule;
  }
}
