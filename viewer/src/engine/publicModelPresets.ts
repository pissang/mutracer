import nativeSketches from './nativeSketches.json';
import type { ModelPreset } from './presets';
import presets from './model-presets.json';

// Shared with the standalone viewer; collection assets are downloaded on demand.
const catalog = presets.filter((preset) => !('category' in preset)) as ModelPreset[];

const native = import.meta.env.MODE === 'native';
const local = !native && import.meta.env.DEV && import.meta.env.VITE_SKETCH_ASSETS_BASE;
export const sketchBase = local ? new URL(local.endsWith('/') ? local : local + '/', location.href).href :
  `https://raw.githubusercontent.com/pissang/mutracer-assets/${native ? nativeSketches.revision : 'main'}/sources/`;

function readPreset(preset: ModelPreset): ModelPreset {
  if (preset.format !== 'sketch' && !preset.url?.endsWith('.mjs')) return preset;
  const url = new URL(preset.url!, sketchBase).href;
  if (!url.startsWith(sketchBase) || preset.stage || preset.camera) throw new Error(`Invalid sketch preset: ${preset.id}`);
  return { ...preset, format: 'sketch', url, thumbnail: preset.thumbnail && new URL(preset.thumbnail, sketchBase).href };
}
export const PUBLIC_MODEL_PRESETS = catalog.map(readPreset);
