import { MATERIAL_TEXTURE_FEATURE_BITS } from './materialTextureSlots.js';
import {DEFAULT_VOLUME_LIGHT_SAMPLES} from './renderingLimits.js';

// Per-dispatch controls share the scene flags with preview jitter.
// Dispatch state only. Enabling glass must not change the specialization key.
export const ACTIVE_TRANSMISSION_BIT = 1 << 24;
export const ADJACENT_ROWS_BIT = 1 << 23;
export const SQRT_ROULETTE_BIT = 0x4000_0000;
export const VOLUME_SAMPLES_SHIFT = 26;
export const VOLUME_SAMPLES_MASK = 7 << VOLUME_SAMPLES_SHIFT;

export function samplingFlags(flags: number, sqrtRoulette: boolean, volumeSamples: number | 'auto' = DEFAULT_VOLUME_LIGHT_SAMPLES, adjacentRows = false) {
  const cleared = flags & ~(ADJACENT_ROWS_BIT | SQRT_ROULETTE_BIT | VOLUME_SAMPLES_MASK);
  const budget = volumeSamples === 'auto' ? 0 : volumeSamples;
  return cleared | (adjacentRows ? ADJACENT_ROWS_BIT : 0) | (sqrtRoulette ? SQRT_ROULETTE_BIT : 0) | (budget << VOLUME_SAMPLES_SHIFT);
}

/** Scene data that changes without changing resource layouts or algorithms. */
export const WGPU_SCENE_FEATURE_BITS: Record<string, number> = {
  USE_ENVMAP: 1,
  ...MATERIAL_TEXTURE_FEATURE_BITS,
  HAS_THIN_FILM: 2 ** 10,
  HAS_COAT: 2 ** 11,
  HAS_FUZZ: 2 ** 12,
  HAS_SUBSURFACE: 2 ** 13,
  HAS_SHADOW_CATCHER: 2 ** 14
};

export function wgpuSceneFeatureFlags(constants: Record<string, boolean | number>) {
  let flags = 0;
  for (const [name, bit] of Object.entries(WGPU_SCENE_FEATURE_BITS)) {
    if (constants[name]) flags |= bit;
  }
  return flags;
}
