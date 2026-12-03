/** Compile-time switches for the WebGPU guiding integrator. */
export interface GuideShaderOptions {
  glossy: boolean;
  roughnessThreshold: number;
  volume: boolean;
  guidedRR: boolean;
  incomingRadianceRIS: boolean;
  adaptiveAlpha: boolean;
  firstBounceOnly: boolean;
  cosineProduct: boolean;
  minGuideSamplesPerLeaf: number;
  minGuideIterations: number;
  uniformOverflow: boolean;
}
