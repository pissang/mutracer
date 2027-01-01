import {graphShaderKey, loadMaterialGraphRuntime} from './materialGraph/lazy.js';
import {scheduleFrame} from '../util/frame.js';
import {generatedTangentLayout} from './compactVertices.js';
import {LIGHT_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES, type ShaderCapabilities} from './shaderCapabilities.js';
import type {TraceRequest, TraceVariant} from './traceCompilation.js';

type Constants = Record<string, number | boolean>;
export type ShaderPrefetch = 'off' | 'idle' | 'editing';

// Each candidate is a possible next scene, never a union of speculative
// features. The ordinary request builder still chooses the exact shader,
// queue layout and compatible retained capabilities for that scene.
export function* materialEdits(scene: Constants, options: {followUp?: boolean; graphs?: readonly unknown[]} = {}): Generator<Constants> {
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
  const layeredGlass = {...glass, ...coat};
  const directions = {...frames, USE_ANISOTROPY_DIRECTIONS: true};
  // Graph anisotropy always selects the direction-aware frame, including
  // zero rotation. Mixed scenes still need the plain OpenPBR tangent path.
  const graphOnly = options.graphs?.length && options.graphs.every(Boolean);
  // Don't expand another full tree of guesses after a hit. Consider
  // related layers and optical properties before spending any slots.
  if (options.followUp) {
    const layered = scene.HAS_COAT || scene.HAS_FUZZ || scene.HAS_THIN_FILM;
    if (layered) {
      yield {...scene, ...film};
      if (!graphOnly) yield {...scene, ...frames};
      yield {...scene, ...directions};
    }
    if (layered || mask & transmission) yield {...scene, ...layeredGlass};
    if (mask & transmission) {
      yield {...scene, HAS_MEDIUM: true};
      yield {...scene, SPECTRAL: true};
    }
    return;
  }
  const changes: Constants[] = [
    mask & transmission ? solid : glass,
    scene.HAS_COAT || scene.HAS_FUZZ ? {HAS_COAT: false, HAS_FUZZ: false} : coat,
    {SPECTRAL: !scene.SPECTRAL},
    {HAS_THIN_FILM: !scene.HAS_THIN_FILM},
    {MATERIAL_CAPABILITIES: mask ^ thinWalled},
    scene.HAS_SUBSURFACE ? {HAS_SUBSURFACE: false, HAS_MEDIUM: false} : scatter,
    scene.HAS_ALPHA ? {HAS_ALPHA: false, HAS_ALPHA_BLEND: false, HAS_ALPHA_MASK: false} : alpha,
    {...glass, HAS_MEDIUM: true},
    {...glass, SPECTRAL: true},
    layeredGlass, film,
    {HAS_BEVEL: !scene.HAS_BEVEL},
    {HAS_SHADOW_CATCHER: !scene.HAS_SHADOW_CATCHER},
    {LIGHT_CAPABILITIES: Number(scene.LIGHT_CAPABILITIES ?? 0) | LIGHT_SHADER_CAPABILITIES.emissive},
    ...(graphOnly ? [directions] : [frames, directions]),
    // Generated tangents remain resident after undo.
    {...layout, USE_TANGENT: false},
    {HAS_ALPHA: true, HAS_ALPHA_MASK: true, HAS_ALPHA_BLEND: false}
  ];
  // A medium needs transmission or subsurface scattering. Adding either
  // from a plain surface is already covered by the paired candidates.
  if (mask & transmission || scene.HAS_SUBSURFACE) changes.push({HAS_MEDIUM: !scene.HAS_MEDIUM});
  if (scene.HAS_MEDIUM) {
    changes.push({...solid, HAS_MEDIUM: false}, {MATERIAL_CAPABILITIES: mask | thinWalled, HAS_MEDIUM: false});
  }
  if (scene.USE_NORMAL_MAPS || scene.USE_COAT_NORMAL_MAPS) {
    const normals = {...coat, USE_COAT_NORMAL_FRAMES: true, USE_ANISOTROPY_DIRECTIONS: true};
    changes.unshift(normals, {...frames, ...normals});
  }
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

// An edited structure may need a new graphPass even when the shader cache
// already holds its editing main. Request that pair immediately and never
// schedule a structure-specific lean compile after the settle delay.
export function selectEditingTrace(lean: TraceRequest, editing: TraceRequest, fallback: TraceRequest | undefined,
  variants: ReadonlyMap<string, TraceVariant>, initialGraph: string | undefined, universal: boolean, tierChange: boolean) {
  const ready = (r: TraceRequest) => variants.get(r.signature)?.status === 'ready';
  if (tierChange || ready(lean) || editing.signature === lean.signature) return {chosen: lean};
  const plan = lean.graphPlan;
  if (plan.shape?.fixed && initialGraph !== undefined && plan.key !== initialGraph &&
      variants.get(editing.signature)?.status !== 'failed') return {chosen: editing};
  const covers = (r: TraceRequest) => graphShaderKey(r.graphPlan) === graphShaderKey(plan);
  const serving = ready(editing) && (universal || covers(editing)) ? editing :
    fallback && ready(fallback) && covers(fallback) ? fallback : undefined;
  return serving ? {chosen: serving, leanRequest: {...lean, since: performance.now()}} : {chosen: lean};
}

export function editingPrefetchPlan<P extends {key: string; graphs: readonly unknown[]; shape?: {universal?: unknown; fixed?: unknown}}>(
  mode: ShaderPrefetch,
  graphPlan: P,
  editingPlan: P | undefined,
  scene: Constants,
  options: {followUp?: boolean; runtimeVertexLayout?: boolean; chosenIsLean: boolean; editingRequest?: TraceRequest; leanRequest?: TraceRequest}
) {
  const canEdit = mode === 'editing' && (!!editingPlan?.shape?.universal || !!editingPlan?.shape?.fixed);
  // After a structural edit the queue already serves the new program. In
  // particular, predicting spectral transport here would compile a separate
  // interpreter main whenever the edited program gains an opcode family.
  const servingEdit = canEdit && graphPlan.shape?.fixed && !options.chosenIsLean && !options.leanRequest;
  // Graph-free scenes prewarm bevel/spectral on the lighter graph-free editing kernel.
  const plan = canEdit && !graphPlan.key ? graphPlan : (canEdit ? editingPlan! : graphPlan);
  return {
    editing: canEdit,
    plan,
    parallelism: canEdit ? 2 : undefined,
    first: canEdit ? (options.chosenIsLean ? options.editingRequest : undefined) : (options.leanRequest ?? (options.followUp ? undefined : options.editingRequest)),
    candidates: servingEdit ? [] : canEdit
      ? editingPrefetchEdits({...scene}, {runtimeVertexLayout: options.runtimeVertexLayout})
      : materialEdits({...scene}, {followUp: options.followUp, graphs: graphPlan.graphs})
  };
}

const variantLimit = 32;
const idleParallelism = 4;
const followUpLimit = 2;
// Pipeline creation front-loads work on the driver thread. Space out
// submissions so a frame resuming mid-prefetch need not wait behind a burst.
const launchSpacing = 80;

// Give an immediately supplied scene one submission interval to select its
// fixed graph queue. That plan cannot use the universal interpreter.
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
    if (job.displacement && job.first.runtimeVertexLayout && job.first.graphPlan.shape?.fixed)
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
        variant.idlePrefetch = 'unused';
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
        if (job.variants.has(request.signature) || job.failed.has(request.signature)) continue;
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
