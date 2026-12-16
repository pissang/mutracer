import * as THREE from 'three';
import { HDRLoader } from 'three/examples/jsm/loaders/HDRLoader.js';
import * as mutracer from '@meimu/mutracer';
import { parseMaterialX } from '@meimu/mutracer/materialx';
import { createLoader, type LoadedModel, type LoadProgress } from './loadModel';
import { MODEL_PRESETS } from './presets';

type ShotScene = { scene: THREE.Scene; camera: THREE.PerspectiveCamera | THREE.OrthographicCamera };
type Output = Look & { duration: number; fps?: number; seedValue?: number };
type ShotModule = {
  output: Output;
  setup(context: { THREE: typeof THREE; mutracer: typeof mutracer; load: ReturnType<typeof loaders>; rng(): number }): Promise<ShotScene> | ShotScene;
  frame(context: ShotScene & { t: number; frame: number }): void;
};

export interface ShotRuntime extends ShotScene {
  settings: Partial<PresetRenderSettings>;
  duration: number;
  evaluate(t: number): void;
}

export function validateShot({ setup, frame, output }: ShotModule) {
  if (typeof setup !== 'function' || typeof frame !== 'function') throw new Error('Expected setup and frame functions');
  for (const value of [output?.duration, output?.fps ?? 30]) {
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

async function importModule(url: string, signal: AbortSignal) {
  const source = await (await asset(url, signal)).text();
  return withBlob(new Blob([source], { type: 'text/javascript' }), id => import(/* @vite-ignore */ id));
}

function loaders(base: string, signal: AbortSignal) {
  const resolve = (path: string) => new URL(path, base).href;
  async function texture(path: string, loader: THREE.Loader<THREE.Texture> = new THREE.TextureLoader()) {
    const blob = await (await asset(resolve(path), signal)).blob();
    return withBlob(blob, url => loader.loadAsync(url));
  }
  return {
    texture,
    hdr: (path: string) => texture(path, new HDRLoader().setDataType(THREE.FloatType)),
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

export async function loadShotModule(url: string, progress: LoadProgress, signal: AbortSignal): Promise<LoadedModel> {
  const preset = MODEL_PRESETS.find(p => p.format === 'shot' && p.url === url);
  if (!preset) throw new Error('Expected a catalog shot');
  const module: ShotModule = await importModule(url, signal);
  validateShot(module);
  progress('parse');
  const { output } = module;
  let seed = output.seedValue ?? 12345;
  const rng = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) / 0x100000000;
  const load = loaders(url, signal);
  const { scene, camera } = await module.setup({ THREE, mutracer, load, rng });
  if (!(scene instanceof THREE.Scene) || !(camera instanceof THREE.PerspectiveCamera || camera instanceof THREE.OrthographicCamera))
    throw new Error('Expected a Three.js scene and camera');
  const shot = {
    scene, camera, settings: shotPresetSettings(output), duration: output.duration,
    evaluate(t: number) { module.frame({ scene, camera, t, frame: Math.floor(t * (output.fps ?? 30)) }); }
  };
  shot.evaluate(0);
  return { name: preset.name, root: scene, animations: [], shot, revoke() {} };
}

import type { AnimationState } from '../store';
import type { PresetRenderSettings } from '../presetSettings';
import { toneMappingValues } from '../toneMapping';

export function advanceTimeline(anim: AnimationState, dt: number) {
  const time = anim.time + dt * anim.speed;
  return { ...anim, time: anim.loop ? time % anim.duration : Math.min(time, anim.duration),
    playing: anim.loop || time < anim.duration };
}

type Look = {
  render?: { bounces?: number; caustics?: { lightTracing?: boolean; photonMapping?: boolean } };
  display?: { toneMapping?: PresetRenderSettings['toneMapping']; toneMappingExposure?: number; agxContrast?: number };
};

export function shotPresetSettings({ render = {}, display = {} }: Look) {
  const settings: Partial<PresetRenderSettings> = {};
  if (Number.isInteger(render.bounces) && render.bounces! >= 0) settings.bounces = render.bounces;
  if (render.caustics) {
    settings.causticLightTracing = !!render.caustics.lightTracing;
    settings.causticPhotonMapping = !!render.caustics.photonMapping;
    settings.caustics = settings.causticLightTracing || settings.causticPhotonMapping;
  }
  if (display.toneMapping && toneMappingValues.includes(display.toneMapping)) settings.toneMapping = display.toneMapping;
  if (Number.isFinite(display.toneMappingExposure)) settings.exposure = display.toneMappingExposure;
  if (Number.isFinite(display.agxContrast)) settings.agxContrast = display.agxContrast;
  return settings;
}
