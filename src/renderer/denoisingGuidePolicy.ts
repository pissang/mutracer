export const GLASS_GUIDE_ALBEDO_THRESHOLD = 0.5;
export const MIN_DIELECTRIC_TRANSMISSION_FOR_GUIDES = 0.98;
export const MIN_METALNESS_FOR_GUIDES = 0.98;
// Mixed materials can still have a dominant image for temporal reprojection.
export const MIN_METALNESS_FOR_VIRTUAL_IMAGE = 0.95;
export const LEGACY_MIRROR_GUIDE_ROUGHNESS = 0.02;
export const SPECULAR_GUIDE_ROUGHNESS_RANGE = [0.08, 0.20] as const;
export const OPAQUE_GUIDE_DIFFUSE_ALPHA = 0.15;
export const OPAQUE_GUIDE_DIFFUSE_FRACTION = 0.5;
export const MAX_DENOISING_GUIDE_DEPTH = 5;
// Raw primary motion.w encodes a miss as 0 and opaque hits (including
// packed gloss) at or above 1. Keep the transmission tag above the hit cutoff.
export const CLEAR_TRANSMISSION_HIT = 0.75;

export interface DenoisingGuideFeatures {
  /** Follow clear glass for OIDN guides. Default false. */
  transmissionDenoisingGuides?: boolean;
  /** Follow dominant opaque reflections in OIDN guides. Default false. */
  opaqueReflectionGuides?: boolean;
  /** Pair eligible first-hit OIDN guides in browser kernels. Default false. */
  pairedTransmissionGuides?: boolean;
  splitGuide?: boolean;
}

/** The spatial guide contract is the same for standalone and offline filters. */
export function usesOIDNGuides(filter?: {type: 'oidn' | 'jnlm'} | {type: 'custom'; oidnGuides?: boolean} | null) {
  return filter?.type === 'custom' ? filter.oidnGuides ?? false : filter?.type === 'oidn';
}

export function validateCustomGuides(filter: {oidnGuides?: boolean}) {
  if (filter.oidnGuides !== undefined && typeof filter.oidnGuides !== 'boolean') {
    throw new TypeError('oidnGuides must be a boolean.');
  }
}
