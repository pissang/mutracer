import { createSketchLibraries, type SketchLibraries } from './sketchLibraries';
import { disposeScene } from './disposeScene';
import nativeSketches from './nativeSketches.json';
import { SketchBehavior, type Behavior } from './sketchBehavior';
import { sketchBase, sketchSourceBase } from './publicModelPresets';
import { validateSketchVolumes } from '../../../src/util/threeVolumes';
import type { Controls } from '../../../src/util/sketchControls';
import { SketchControls } from './sketchControls';
import type { AnimationState } from '../store';
import { POST_FIELDS, POST_RANGES, type PresetRenderSettings } from '../presetSettings';
import { toneMappingValues } from '../toneMapping';

import * as THREE from 'three';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import * as mutracer from '@meimu/mutracer';
import { parseMaterialX } from '@meimu/mutracer/materialx';
import { createLoader, type LoadedModel, type LoadProgress } from './loadModel';
import { MODEL_PRESETS } from './presets';

const DEFAULT_FPS = 24;
type SketchScene = { scene: THREE.Scene; camera: THREE.PerspectiveCamera | THREE.OrthographicCamera };
type Output = Look & { duration?: number; fps?: number; seedValue?: number };
type ProgressListener = (error?: Error) => void;
type SketchUpdates = { signal: AbortSignal; changed(): void; fail(error: Error): void };
type SketchModule = {
  output: Output;
  requires?: string[];
  controls?: Controls;
  ui?: Partial<SketchUi>;
  behavior?(context: SketchLibraries & SketchScene & Pick<SketchControls, 'state' | 'set'> & {
    THREE: typeof THREE; load: ReturnType<typeof loaders>; rng(): number;
  }): Behavior | Promise<Behavior>;
  setup(context: SketchLibraries & SketchUpdates & { THREE: typeof THREE; mutracer: typeof mutracer; load: ReturnType<typeof loaders>; rng(): number }): Promise<SketchScene> | SketchScene;
  frame(context: SketchScene & { t: number; frame: number; state: Record<string, number> }): void;
};

/** Look of the sketch controls overlay. */
/** `accent` is omitted to use the editor's accent. */
export type SketchUi = { layout: 'card' | 'bar'; theme: 'light' | 'dark'; accent?: string };

export function sketchUi({ layout = 'card', theme = 'light', accent }: Partial<SketchUi> = {}): SketchUi {
  if (!['card', 'bar'].includes(layout) || !['light', 'dark'].includes(theme) || accent !== undefined && !/^#[0-9a-f]{6}$/i.test(accent))
    throw new Error('Invalid sketch ui');
  return accent === undefined ? { layout, theme } : { layout, theme, accent };
}

export interface SketchRuntime extends SketchScene {
  updates?(listener: ProgressListener): void;
  settings: Partial<PresetRenderSettings>;
  /** The declared look, validated; undefined when the sketch exports no `ui`. */
  ui?: SketchUi;
  /** Timeline length in seconds; 0 for a still sketch, which has no timeline. */
  duration: number;
  behavior: SketchBehavior;
  controls: SketchControls;
  /** Returns true when the module may have changed the camera projection. */
  evaluate(t: number, dt?: number): boolean;
  /** Makes the next evaluation run the module's frame again. */
  invalidate(): void;
}

export function validateSketch({ setup, frame, output }: SketchModule) {
  if (typeof setup !== 'function' || typeof frame !== 'function') throw new Error('Expected setup and frame functions');
  if (!output || typeof output !== 'object') throw new Error('Expected an output object');
  for (const value of [output.duration ?? 1, output.fps ?? DEFAULT_FPS]) {
    if (!Number.isFinite(value) || value <= 0) throw new Error('Expected positive duration and fps');
  }
}

async function asset(url: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, cache: 'no-cache', redirect: 'error' });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response;
}

async function withBlob<T>(blob: Blob, read: (url: string) => Promise<T>) {
  const url = URL.createObjectURL(blob);
  try { return await read(url); }
  finally { URL.revokeObjectURL(url); }
}

const libraries = createSketchLibraries(bytes =>
  withBlob(new Blob([bytes], { type: 'text/javascript' }), id => import(/* @vite-ignore */ id)));

// A fresh module instance resets module-level state on Reset all.
let instance = 0;
export function nativeSketchPath(url: string) {
  const path = nativeSketches.modules.find(name => sketchSourceBase(name) + name === url);
  if (!path) throw new Error('Unapproved native sketch module');
  return `/sketch/${path}?instance=${++instance}`;
}

async function importModule(url: string, signal: AbortSignal) {
  if (import.meta.env.MODE === 'native') {
    signal.throwIfAborted();
    const id = new URL(nativeSketchPath(url), document.baseURI).href;
    const module = await import(/* @vite-ignore */ id);
    signal.throwIfAborted();
    return module;
  }
  if (!url.startsWith(sketchBase)) throw new Error('Outside sketch sources');
  const source = await (await asset(url, signal)).text();
  return withBlob(new Blob([source], { type: 'text/javascript' }), id => import(/* @vite-ignore */ id));
}

export function loaders(base: string, signal: AbortSignal) {
  const resolve = (path: string) => new URL(path, base).href;
  async function texture(path: string, loader: THREE.Loader<THREE.Texture> = new THREE.TextureLoader()) {
    const blob = await (await asset(resolve(path), signal)).blob();
    return withBlob(blob, url => loader.loadAsync(url));
  }
  return {
    async usdBrep() {
      const { usdBrep } = await import('./usdBrep');
      signal.throwIfAborted();
      return usdBrep();
    },
    module: (path: string) => importModule(resolve(path), signal),
    texture,
    async hdr(path: string) {
      const image = await texture(path, new HDRLoader().setDataType(THREE.FloatType));
      image.mapping = THREE.EquirectangularReflectionMapping;
      return image;
    },
    async gltf(path: string) {
      const url = resolve(path);
      return createLoader().parseAsync(await (await asset(url, signal)).arrayBuffer(), new URL('.', url).href);
    },
    async materialX(input: string | { source: string }, { materialName }: { materialName?: string } = {}) {
      const url = typeof input === 'string' ? resolve(input) : base;
      const xml = typeof input === 'string' ? await (await asset(url, signal)).text() : input.source;
      const parsed = parseMaterialX(xml, materialName);
      if (parsed.graph) for (const [id, ref] of parsed.images) {
        const image = await texture(new URL(ref.file, url).href);
        const map = new mutracer.Texture(image.image as HTMLImageElement);
        map.colorSpace = ref.srgb ? 'srgb' : 'linear';
        if (ref.wrapS) map.wrapS = ref.wrapS;
        if (ref.wrapT) map.wrapT = ref.wrapT;
        parsed.graph.setInput(id, 'file', { type: 'filename', value: map });
      }
      return parsed;
    }
  };
}

export async function loadSketchModule(url: string, progress: LoadProgress, signal: AbortSignal): Promise<LoadedModel> {
  const preset = MODEL_PRESETS.find(p => p.format === 'sketch' && p.url === url);
  if (!preset) throw new Error('Expected a catalog sketch');
  const module = await importModule(url, signal);
  progress('parse');
  return setupSketch(module, preset.name, loaders(url, signal), signal, preset.walk?.camera);
}

export async function setupSketch(module: SketchModule, name: string, load: ReturnType<typeof loaders>, parent?: AbortSignal, defaultView?: string): Promise<LoadedModel> {
  const controller = new AbortController();
  const signal = parent ? AbortSignal.any([parent, controller.signal]) : controller.signal;
  signal.throwIfAborted();
  let listener: ProgressListener | undefined;
  let failure: Error | undefined;
  const updates = {
    signal,
    changed() { if (!signal.aborted) listener?.(); },
    fail(error: Error) {
      if (signal.aborted) return;
      failure = error;
      controller.abort(error);
      listener?.(error);
    }
  };
  let root: THREE.Scene | undefined;
  try {
    const sketch = await initializeSketch(module, load, updates, scene => { root = scene; }, defaultView);
    signal.throwIfAborted();
    sketch.updates = notify => {
      if (failure) notify(failure);
      else if (!signal.aborted) listener = notify;
    };
    return {
      // The sketch's own lights and environment are its scene lighting.
      name, root: sketch.scene, animations: [], sketch, lighting: { available: true, environment: null, warnings: [] },
      revoke() { listener = undefined; controller.abort(); sketch.controls.notify = undefined; }
    };
  } catch (error) {
    controller.abort();
    if (root) disposeScene(root);
    throw error;
  }
}

async function initializeSketch(module: SketchModule, load: ReturnType<typeof loaders>, updates: SketchUpdates,
  own: (scene: THREE.Scene) => void, defaultView?: string): Promise<SketchRuntime> {
  validateSketch(module);
  if (module.behavior !== undefined && typeof module.behavior !== 'function') throw new Error('Invalid sketch behavior');
  const controls = new SketchControls(module.controls, defaultView);
  const ui = module.ui === undefined ? undefined : sketchUi(module.ui);
  const { output } = module;
  let seed = output.seedValue ?? 12345;
  const rng = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000;
  if (import.meta.env.MODE === 'native' && module.requires?.length)
    throw new Error('CDN libraries are unavailable in the native viewer');
  const shared = module.requires === undefined ? {} : await libraries(module.requires);
  updates.signal.throwIfAborted();
  const { scene, camera } = await module.setup({ ...updates, ...shared, THREE, mutracer, load, rng }) ?? {};
  if (scene instanceof THREE.Scene) own(scene);
  updates.signal.throwIfAborted();
  if (!(scene instanceof THREE.Scene) || !(camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera))
    throw new Error('Expected a Three.js scene and camera');
  const script = await module.behavior?.({ ...shared, THREE, scene, camera, load, rng, state: controls.state, set: controls.set });
  updates.signal.throwIfAborted();
  if (module.behavior && (!script || typeof script !== 'object')) throw new Error('Expected behavior hooks');
  const behavior = new SketchBehavior(script);
  let previous = NaN;
  const sketch = {
    behavior, controls, ui, scene, camera, settings: sketchPresetSettings(output), duration: output.duration ?? 0,
    evaluate(t: number, dt = 0) {
      const dirty = controls.update(dt);
      const changed = dirty || t !== previous || behavior.active;
      if (changed) module.frame({ scene, camera, t, state: controls.state, frame: Math.floor(t * (output.fps ?? DEFAULT_FPS)) });
      previous = t;
      behavior.advance(dt, dirty);
      return changed;
    },
    invalidate() { previous = NaN; }
  };
  sketch.evaluate(0);
  validateSketchVolumes(scene);
  return sketch;
}

export function advanceTimeline(anim: AnimationState, dt: number) {
  const time = anim.time + dt * anim.speed;
  return { ...anim, time: anim.loop ? time % anim.duration : Math.min(time, anim.duration),
    playing: anim.loop || time < anim.duration };
}

type Look = {
  render?: { bounces?: number; caustics?: { lightTracing?: boolean; photonMapping?: boolean } };
  display?: Partial<Pick<PresetRenderSettings, 'toneMapping' | 'agxContrast' | keyof typeof POST_RANGES>>
    & { toneMappingExposure?: number };
};

export function sketchPresetSettings({ render = {}, display = {} }: Look) {
  const settings: Partial<PresetRenderSettings> = {};
  if (render.bounces !== undefined && Number.isInteger(render.bounces) && render.bounces > 0) settings.bounces = render.bounces;
  if (render.caustics) {
    settings.causticLightTracing = !!render.caustics.lightTracing;
    settings.causticPhotonMapping = !!render.caustics.photonMapping;
    settings.caustics = settings.causticLightTracing || settings.causticPhotonMapping;
  }
  if (display.toneMapping && toneMappingValues.includes(display.toneMapping)) settings.toneMapping = display.toneMapping;
  if (display.toneMappingExposure !== undefined && display.toneMappingExposure >= 0 && Number.isFinite(display.toneMappingExposure)) settings.exposure = display.toneMappingExposure;
  if (Number.isFinite(display.agxContrast)) settings.agxContrast = display.agxContrast;
  for (const key of POST_FIELDS) {
    const value = display[key], [min, max] = POST_RANGES[key];
    if (typeof value === 'number' && Number.isFinite(value) && value >= min && value <= max) settings[key] = value;
  }
  return settings;
}
