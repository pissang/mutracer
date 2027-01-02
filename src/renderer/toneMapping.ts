import type {ToneMapping, ToneMappingParams} from './RenderingPipeline.js';

export const AGX_CONTRAST_RANGE = [.5, 2] as const;
export const toneModes = {agx: 0, aces: 1, cineon: 2, reinhard: 3, linear: 4} satisfies Record<ToneMapping, number>;

// Blender 5.2 config.ocio, AgX Log (contrast, saturation). Interpolate
// between measured settings and hold the endpoint compensation outside them.
export const compensation = [
  [.7, 1.15], [.8, 1.1], [.9, 1.05], [1, 1], [1.2, 1], [1.4, .95], [1.57, .9]
] as const;

function compensatedSaturation(contrast: number) {
  if (contrast <= compensation[0][0]) return compensation[0][1];
  for (let i = 1; i < compensation.length; i++) {
    const [end, to] = compensation[i];
    if (contrast <= end) {
      const [start, from] = compensation[i - 1];
      return from + (to - from) * ((contrast - start) / (end - start));
    }
  }
  return compensation[compensation.length - 1][1];
}

export function toneUniforms(params: ToneMappingParams = {}) {
  const mode = params.toneMapping ?? 'agx';
  const toneMappingMode = Object.hasOwn(toneModes, mode) ? toneModes[mode] : toneModes.agx;
  const [min, max] = AGX_CONTRAST_RANGE;
  const value = params.agxContrast ?? 1;
  const contrast = toneMappingMode === toneModes.agx && Number.isFinite(value)
    ? Math.min(max, Math.max(min, value)) : 1;
  return {
    toneMappingMode, agxParams: [contrast, compensatedSaturation(contrast)],
    exposure: params.exposure ?? 1, contrast: params.contrast ?? 1, saturation: params.saturation ?? 1,
    temperature: params.temperature ?? 0, tint: params.tint ?? 0, vignette: params.vignette ?? 0
  };
}

type Uniforms = ReturnType<typeof toneUniforms>;
export function sameToneUniforms(a: Uniforms, b: Uniforms) {
  return a.toneMappingMode === b.toneMappingMode && a.agxParams[0] === b.agxParams[0]
    && a.exposure === b.exposure && a.contrast === b.contrast && a.saturation === b.saturation
    && a.temperature === b.temperature && a.tint === b.tint && a.vignette === b.vignette;
}
