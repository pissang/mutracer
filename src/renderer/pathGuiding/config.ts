export type GuideSurfaceSampling = 'mixture' | 'ris';

/** Compile-time switches for the WebGPU guiding integrator. */
export interface GuideShaderOptions {
  surfaceSampling: GuideSurfaceSampling;
  glossy: boolean;
  roughnessThreshold: number;
  volume: boolean;
  guidedRR: boolean;
  incomingRadianceRIS: boolean;
  adaptiveAlpha: boolean;
  firstBounceOnly: boolean;
  cosineProduct: boolean;
  minSurfaceComponentWeight?: number;
  minGuideSamplesPerLeaf: number;
  minGuideIterations: number;
  uniformOverflow: boolean;
}
