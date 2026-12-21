// Beauty and reflection motion use the same segment bounds.
export function analyticHitInSegmentWgsl(distance: string, ray: string, maximum: string) {
  return `${distance} != INF && ${distance} > ${ray}.tMin && ${distance} <= ${maximum}`;
}

export function analyticHitsWgsl(caustics: boolean) {
  return /* wgsl */ `
fn accumulateAnalyticHits(path: ptr<function, Path>, channel: i32, maximum: f32) {
  // Each segment owns (tMin, end]. A light terminates shading, but null
  // coverage can still expose other lights or the environment.
  let emitter = (*path).ray;
  var lightSample: LightSampleRec;
  for (var i = 0; i < rtUniform.lightsCount; i++) {
    let light: Light = analyticLights[i];
    let d = intersectLight(emitter, light, &lightSample);
    lightSample.pdf *= light.selectionPmf;
    if (${analyticHitInSegmentWgsl('d', 'emitter', 'maximum')}) {
      let misWeight = bsdfMISWeight((*path).scatteringPdf, lightSample.pdf);
      if (SPECTRAL) {
        lightSample.emission = sampling_spectral_rgb_filter(lightSample.emission, channel);
      }
      ${caustics ? 'if (!causticHitOwned(*path, true, true)) { causticHotRecord(*path,misWeight*lightSample.emission,2u); ' : ''}(*path).li += misWeight * (*path).beta * lightSample.emission;${caustics ? ' }' : ''}
      (*path).alpha = 1.0;
      (*path).hitLight = true;
    }
  }
}
`;
}
