import type {ReadonlyMathArray} from '../math/types.js';
import {mat4} from '../math.js';
import halton from './halton.js';

/** Camera raster coordinates, with positive Y pointing up. */
export type PreviewJitter = readonly [number, number];

export const PREVIEW_JITTER_PHASES = 16;
// Full-pixel shifts change thin-surface coverage in phase across the image.
const PREVIEW_JITTER_SCALE = 0.125;
// Browser preview controls share the scene flag word.
export const PREVIEW_JITTER_BIT = 0x8000_0000;
export const SINGLE_SAMPLE_PREVIEW_BIT = 0x2000_0000;
// Three bits below the preview flags. Zero selects adaptive volume lighting.
export const VOLUME_SAMPLES_SHIFT = 26;
export const VOLUME_SAMPLES_MASK = 7 << VOLUME_SAMPLES_SHIFT;
export function previewFlags(flags: number, samples: number, volumeSamples: number | 'auto' = 1) {
  const cleared = flags & ~(PREVIEW_JITTER_BIT | SINGLE_SAMPLE_PREVIEW_BIT | VOLUME_SAMPLES_MASK);
  const jitter = samples > 0 ? PREVIEW_JITTER_BIT : 0;
  if (samples !== 1) return cleared | jitter;
  const budget = volumeSamples === 'auto' ? 0 : volumeSamples;
  return cleared | jitter | SINGLE_SAMPLE_PREVIEW_BIT | (budget << VOLUME_SAMPLES_SHIFT);
}

// At higher sample counts the beauty converges within each frame. Keep
// its original sampling and stable guide positions in that regime.
export const PREVIEW_JITTER_SAMPLE_LIMIT = 16;

export function usesPreviewJitter(samples: number) {
  return samples < PREVIEW_JITTER_SAMPLE_LIMIT;
}

export function previewJitter(frame: number): PreviewJitter {
  const phase = frame % PREVIEW_JITTER_PHASES + 1;
  return [(halton(phase, 2) - .5) * PREVIEW_JITTER_SCALE, (halton(phase, 3) - .5) * PREVIEW_JITTER_SCALE];
}

/** Shift projected points into the grid of samples whose rays were offset by jitter. */
export function jitteredProjection(projection: ReadonlyMathArray, jitter: PreviewJitter, width: number, height: number) {
  const result = mat4.copy(mat4.create(), projection);
  for (let column = 0; column < 16; column += 4) {
    result[column] -= 2 * jitter[0] / width * projection[column + 3];
    result[column + 1] -= 2 * jitter[1] / height * projection[column + 3];
  }
  return result;
}

export const previewJitterWGSL = /* wgsl */ `
fn hasPreviewJitter() -> bool {
  return (rtUniform.sceneFeatureFlags & ${PREVIEW_JITTER_BIT}u) != 0u;
}
fn previewSampleOffset(sample: u32, size: vec2f) -> vec2f {
  // The first beauty sample uses the same raster position as the center AOV.
  // Subsequent samples cover the pixel, with the same phase in beauty and AOVs.
  if (sample == 0u) { return rtUniform.jitter; }
  return (fract(sample2D(CAMERA_PIXEL) + rtUniform.jitter * size) - .5) / size;
}
`;
