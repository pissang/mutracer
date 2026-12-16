import type { ModelPreset } from './presets';
import presets from './model-presets.json';

// Shared with the standalone viewer; collection assets are downloaded on demand.
const catalog = presets.filter((preset) => !('category' in preset)) as ModelPreset[];

export const shotBase = import.meta.env.DEV && import.meta.env.VITE_SHOT_ASSETS_BASE ||
  'https://raw.githubusercontent.com/pissang/mutracer-assets/main/sources/';

function readPreset(preset: ModelPreset): ModelPreset {
  if (preset.format !== 'shot' && !preset.url?.endsWith('.mjs')) return preset;
  const url = new URL(preset.url!, shotBase).href;
  if (!url.startsWith(shotBase) || preset.stage || preset.camera) throw new Error(`Invalid shot preset: ${preset.id}`);
  return { ...preset, format: 'shot', url, thumbnail: preset.thumbnail && new URL(preset.thumbnail, shotBase).href };
}
export const PUBLIC_MODEL_PRESETS = catalog.map(readPreset).filter(p => import.meta.env.MODE !== 'native' || p.format !== 'shot');
