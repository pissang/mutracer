import {generatedTangentLayout} from './compactVertices.js';
import {LIGHT_SHADER_CAPABILITIES, MATERIAL_SHADER_CAPABILITIES, type ShaderCapabilities} from './shaderCapabilities.js';
import type {TraceRequest, TraceVariant} from './traceCompilation.js';

type Constants = Record<string, number | boolean>;
export type ShaderPrefetch = 'off' | 'idle' | 'editing';

// Each candidate is a possible next scene, never a union of speculative
// features. The ordinary request builder still chooses the exact shader,
// queue layout and compatible retained capabilities for that scene.
export function* materialEdits(scene: Constants) {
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
    {...glass, ...coat},
    {...coat, HAS_THIN_FILM: true},
    {HAS_BEVEL: !scene.HAS_BEVEL},
    {HAS_SHADOW_CATCHER: !scene.HAS_SHADOW_CATCHER},
    {LIGHT_CAPABILITIES: Number(scene.LIGHT_CAPABILITIES ?? 0) | LIGHT_SHADER_CAPABILITIES.emissive},
    frames,
    {...frames, USE_ANISOTROPY_DIRECTIONS: true},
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

// Two quiet periods separated by a GPU fence keep compilation out of
// long batches, including a renderer alternating between two views.
const idleDelay = 2500;
const variantLimit = 32;
const idleParallelism = 4;
// Pipeline creation front-loads work on the driver thread. Space out
// submissions so a frame resuming mid-prefetch need not wait behind a burst.
const launchSpacing = 80;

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
  queue: GPUQueue;
  ready(inFlight: number): boolean;
  candidates: Iterable<Constants>;
  first?: TraceRequest;
  request(scene: Constants): TraceRequest;
  variants: Map<string, TraceVariant>;
  failed: Set<string>;
  start(request: TraceRequest): TraceVariant;
}

// Either shader may win the race to the first frame. Prepare its counterpart
// even if the renderer stops before another update can request it.
function* requests(job: Preparation) {
  if (job.first) yield job.first;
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

  private lastFrame = 0;
  private cancel?: () => void;
  private firstFrame?: () => void;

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
    if (!this.cancel) return;
    this.lastFrame = performance.now();
    this.firstFrame?.();
    this.firstFrame = undefined;
  }

  stop() {
    this.cancel?.();
    this.cancel = this.firstFrame = undefined;
  }

  prepare(job: Preparation) {
    this.stop();
    const needed = new Set<string>();
    const candidates = requests(job);
    let stopped = false;
    let scheduled = false;
    let running = 0;
    let nextLaunch = 0;
    let drainedFrame: number | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let idle: number | undefined;
    this.cancel = () => {
      stopped = true;
      clearTimeout(timer);
      if (idle !== undefined) cancelIdleCallback(idle);
    };
    const schedule = () => {
      if (stopped || scheduled) return;
      scheduled = true;
      const remaining = Math.max(this.lastFrame + idleDelay, nextLaunch) - performance.now();
      if (remaining > 0 || !job.ready(running)) {
        timer = setTimeout(retry, remaining > 0 ? remaining : idleDelay);
        return;
      }
      const next = () => {
        idle = undefined;
        if (!stopped) void job.queue.onSubmittedWorkDone().then(advance).catch(() => { if (!stopped) this.stop(); });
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
    const advance = () => {
      if (stopped) return;
      if (performance.now() - this.lastFrame < idleDelay || !job.ready(running)) return retry();
      // Long batches may still be executing when the CPU first looks
      // idle. Require a second quiet period after the GPU fence. Once
      // confirmed, the idle window lasts until another frame is encoded.
      if (drainedFrame !== this.lastFrame) {
        drainedFrame = this.lastFrame;
        timer = setTimeout(retry, idleDelay);
        return;
      }
      scheduled = false;
      for (;;) {
        const candidate = candidates.next();
        if (candidate.done) break;
        const request = candidate.value;
        needed.add(request.signature);
        if (job.variants.has(request.signature) || job.failed.has(request.signature)) continue;
        if (job.variants.size >= variantLimit) {
          const stale = Array.from(job.variants).find(([key, v]) =>
            v.idlePrefetch === 'unused' && v.status !== 'pending' && !needed.has(key));
          if (!stale) break;
          job.variants.delete(stale[0]);
        }
        compile(request);
        nextLaunch = performance.now() + launchSpacing;
        if (running < idleParallelism) schedule();
        return;
      }
      this.stop();
    };
    this.firstFrame = schedule;
  }
}
