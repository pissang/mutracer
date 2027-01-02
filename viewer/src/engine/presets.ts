import environmentPresets from './environment-presets.json';
import type { EnvResolution } from '../store';
import type { ModelCamera } from './modelCamera';
import type { PresetStage, PresetRenderSettings } from '../presetSettings';
import { PUBLIC_MODEL_PRESETS } from './publicModelPresets';
import { RESEARCH_MODEL_PRESETS } from './researchModelPresets';
import type { ExampleFeature, ExampleKind } from './exampleTags';

// Material swatches are bundled for offline use.
const THUMBNAILS = import.meta.glob<string>(['../assets/thumbnails/material-*.webp', '../assets/thumbnails/materialx-*.webp'], { eager: true, query: '?url', import: 'default' });
export const thumbnailUrl = (name: string): string | undefined => THUMBNAILS[`../assets/thumbnails/${name}.webp`];

export interface ModelPreset {
  format?: 'sketch';
  id: string;
  name: string;
  /** What the example shows: its subject. */
  kind: ExampleKind;
  /** Rendering features the example is good for showing. */
  tags: ExampleFeature[];
  /** `null` builds the scene in code. */
  url: string | null;
  thumbnail?: string;
  license: 'CC0' | 'CC-BY 3.0' | 'CC-BY 4.0' | 'CC-BY-NC 4.0' | 'CC-BY-NC-SA 4.0' | 'Mixed (see source)';
  licenseUrl?: string;
  attributionUrl?: string;
  originalSceneUrl?: string;
  nonCommercial?: boolean;
  /** Author attribution for the example. */
  credit: string;
  sourceUrl: string;
  sizeMB?: number;
  /** Sketches with first-person walking enabled on entry. */
  walk?: { camera?: string };
  /** Default preview view in grounded model coordinates. */
  camera?: ModelCamera;
  /** Default stage and lighting, applied the first time the example opens. */
  stage?: PresetStage;
  /** Render choices applied on a fresh load or Reset all. */
  renderSettings?: Partial<PresetRenderSettings>;
  category?: 'research';
  /** Builds through a browser-only runtime; the native viewer leaves it out. */
  webOnly?: boolean;
}

export const MODEL_PRESETS: ModelPreset[] = [...PUBLIC_MODEL_PRESETS, ...RESEARCH_MODEL_PRESETS];

export interface EnvironmentPreset {
  id: string;
  name: string;
  /** `false` is the procedural sky. */
  polyHaven: boolean;
  thumbnail: string | null;
}

/** Poly Haven serves every HDRI at several widths; 1K is about 1.5 MB, 4K about 25 MB. */
export const ENV_RESOLUTIONS: { value: EnvResolution; label: string; size: string }[] = [
  { value: '1k', label: '1K', size: '~1.5 MB' },
  { value: '2k', label: '2K', size: '~6 MB' },
  { value: '4k', label: '4K', size: '~25 MB' }
];

export function environmentUrl(preset: EnvironmentPreset, resolution: EnvResolution) {
  return preset.polyHaven
    ? `https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/${resolution}/${preset.id}_${resolution}.hdr`
    : null;
}

/** Poly Haven HDRIs are CC0. */
export const ENVIRONMENT_PRESETS: EnvironmentPreset[] = environmentPresets.map((preset) => ({
  ...preset,
  thumbnail: preset.polyHaven ? `https://cdn.polyhaven.com/asset_img/thumbs/${preset.id}.png?width=256` : null
}));
