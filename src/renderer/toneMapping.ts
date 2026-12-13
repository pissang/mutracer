import type {ToneMapping, ToneMappingParams} from './RenderingPipeline.js';

export const AGX_RANGES = {
  agxContrast: [.5, 2], agxSaturation: [0, 2], agxSlope: [.5, 1.5], agxPower: [.5, 1.5]
} as const;

// Blender's AgX Log grades, plus the published Hue recipe from meenphie.
// https://github.com/blender/blender/blob/main/release/datafiles/colormanagement/config.ocio
// https://github.com/meenphie/AgX-Tonemapping-Unity#what-is-this
// Only numeric control settings are used. No external LUTs or shader code.
export const AGX_LOOKS = {
  'very-low-contrast': [.7, 1.15, 1, 1],
  'low-contrast': [.8, 1.1, 1, 1],
  'medium-low-contrast': [.9, 1.05, 1, 1],
  base: [1, 1, 1, 1],
  'medium-high-contrast': [1.2, 1, 1, 1],
  'high-contrast': [1.4, .95, 1, 1],
  'very-high-contrast': [1.57, .9, 1, 1],
  punchy: [1, 1, 1, 1.0912],
  greyscale: [1, 0, 1, 1],
  hue: [1, 1.3, 1.1, 1.1]
} as const;

export type AgXLook = keyof typeof AGX_LOOKS;
const modes = {agx: 0, aces: 1, cineon: 2, reinhard: 3, linear: 4, 'agx-blender': 5} as const;
export const AGX_MODES = {base: modes['agx-blender'], punchy: 6, greyscale: 7};

export function resolveAgX(toneMapping: ToneMapping, agxLook: AgXLook = 'base') {
  if (toneMapping === 'agx-high-contrast') return {toneMapping: 'agx-blender', agxLook: 'high-contrast'} as const;
  return {
    toneMapping: Object.hasOwn(modes, toneMapping) ? toneMapping : 'agx',
    agxLook: Object.hasOwn(AGX_LOOKS, agxLook) ? agxLook : 'base'
  } as const;
}

function multiplier(value: number | undefined, [min, max]: readonly [number, number]) {
  return value !== undefined && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : 1;
}

export function toneUniforms(params: ToneMappingParams = {}) {
  const {toneMapping, agxLook} = resolveAgX(params.toneMapping ?? 'agx', params.agxLook);
  const enabled = toneMapping === 'agx-blender';
  const [contrast, saturation, slope, power] = AGX_LOOKS[agxLook];
  return {
    toneMappingMode: enabled && (agxLook === 'punchy' || agxLook === 'greyscale') ? AGX_MODES[agxLook] : modes[toneMapping],
    agxParams: enabled ? [
      contrast * multiplier(params.agxContrast, AGX_RANGES.agxContrast),
      saturation * multiplier(params.agxSaturation, AGX_RANGES.agxSaturation),
      slope * multiplier(params.agxSlope, AGX_RANGES.agxSlope),
      power * multiplier(params.agxPower, AGX_RANGES.agxPower)
    ] : [...AGX_LOOKS.base],
    exposure: params.exposure ?? 1, contrast: params.contrast ?? 1, saturation: params.saturation ?? 1,
    temperature: params.temperature ?? 0, tint: params.tint ?? 0, vignette: params.vignette ?? 0
  };
}

type Uniforms = ReturnType<typeof toneUniforms>;
export function sameToneUniforms(a: Uniforms, b: Uniforms) {
  return a.toneMappingMode === b.toneMappingMode && a.agxParams.every((v, i) => v === b.agxParams[i])
    && a.exposure === b.exposure && a.contrast === b.contrast && a.saturation === b.saturation
    && a.temperature === b.temperature && a.tint === b.tint && a.vignette === b.vignette;
}
