import nativeSketches from './nativeSketches.json';
import type { ModelPreset } from './presets';
import presets from './model-presets.json';

// Shared with the standalone viewer; collection assets are downloaded on demand.
const native = import.meta.env.MODE === 'native';
const catalog = (presets as ModelPreset[]).filter((preset) => !preset.category && !(native && preset.webOnly));
const local = !native && import.meta.env.DEV && import.meta.env.VITE_SKETCH_ASSETS_BASE;
export const sketchBase = local ? new URL(local.endsWith('/') ? local : local + '/', location.href).href :
  nativeSketches.sourceTemplate.replace('{revision}', native ? nativeSketches.revision : 'main');

function readPreset(preset: ModelPreset): ModelPreset {
  if (preset.format !== 'sketch' && !preset.url?.endsWith('.mjs')) return preset;
  const url = new URL(preset.url!, sketchBase).href;
  if (!url.startsWith(sketchBase) || preset.stage || preset.camera) throw new Error(`Invalid sketch preset: ${preset.id}`);
  return { ...preset, format: 'sketch', url, thumbnail: preset.thumbnail && new URL(preset.thumbnail, sketchBase).href };
}
export const PUBLIC_MODEL_PRESETS = catalog.map(readPreset);
