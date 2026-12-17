/** Example types, in the order the Examples browser lists them. */
export const EXAMPLE_KINDS = {
  scene: 'Scenes',
  product: 'Products',
  vehicle: 'Vehicles & machines',
  character: 'Characters',
  test: 'Material tests'
} as const;
export type ExampleKind = keyof typeof EXAMPLE_KINDS;

/** Feature tags, in the order the Examples browser offers them as filters. */
export const EXAMPLE_FEATURES = [
  'Caustics', 'Fog', 'Volumes', 'Dispersion', 'Glass', 'Clearcoat', 'Metal', 'Sheen', 'Subsurface', 'Iridescence',
  'Emissive', 'Indirect light', 'Textures', 'Dense geometry', 'Animated', 'Controls'
] as const;
export type ExampleFeature = typeof EXAMPLE_FEATURES[number];

export const FEATURE_HINTS: Partial<Record<ExampleFeature, string>> = {
  Fog: 'Fog, haze or dust in the air',
  Volumes: 'Light absorbed or scattered inside glass or liquid',
  Animated: 'Plays an animation',
  Controls: 'Has scene controls such as finishes, lights or views'
};
