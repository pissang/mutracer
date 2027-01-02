import type { DenoiserOptions } from '@meimu/mutracer';
import type { Settings } from '../store';
export const DENOISER_FIELDS = [
  'denoise', 'denoiseModel', 'denoiseWhileConverging', 'previewEnabled',
  'jnlmStrength', 'jnlmSearchRadius', 'jnlmPatchRadius', 'jnlmAlbedoBandwidth', 'jnlmNormalBandwidth', 'jnlmIterations',
  'oidnModel', 'oidnMaxTileSize'
] as const satisfies readonly (keyof Settings)[];
/** Allow GPU temporal reconstruction only while the master denoiser is enabled. */
export function temporalDenoiseEnabled(s: Pick<Settings, 'denoise' | 'output'>) {
  return s.denoise && s.output === 'final';
}

/** Per-output schedules and networks. */
export function getDenoiserOptions(s: Settings, weightsBaseUrl: string, preview = false, native = false): DenoiserOptions | null {
  if (!s.denoise || (preview && !s.denoiseWhileConverging)) return null;
  const schedule = preview ? 'every-sample' : s.denoiseWhileConverging ? 'progressive' : 'converged';
  return s.denoiseModel === 'jnlm' ? {
    schedule, type: 'jnlm', strength: s.jnlmStrength, searchRadius: s.jnlmSearchRadius,
    patchRadius: s.jnlmPatchRadius, albedoBandwidth: s.jnlmAlbedoBandwidth,
    normalBandwidth: s.jnlmNormalBandwidth, iterations: s.jnlmIterations
  } : {schedule, type: 'oidn', model: preview ? 'small' : s.denoiseModel,
    // Preview frames are small and latency-bound: denoise them as one whole image.
    // Only the native host still honors a fixed tile size; the web library sizes tiles itself.
    ...(native && !preview && s.oidnMaxTileSize ? {maxTileSize: s.oidnMaxTileSize} : {}), weightsBaseUrl};
}
