import {TREE_MIN_LIGHTS, LIGHT_HIT_TREE_MIN_COUNT} from '../../lightConstants.js';

// Beauty and reflection motion use the same segment bounds.
export function analyticHitInSegmentWgsl(distance: string, ray: string, maximum: string) {
  return `${distance} != INF && ${distance} > ${ray}.tMin && ${distance} <= ${maximum}`;
}

export function analyticHitsWgsl(caustics: boolean, transparentShadows = false, lightTree = false) {
  return /* wgsl */ `
fn accumulateAnalyticHits(path: ptr<function, Path>, channel: i32, maximum: f32) {
  // Each segment owns (tMin, end]. A light terminates shading, but null
  // coverage can still expose other lights or the environment.
  let emitter = (*path).ray;
  var lightSample: LightSampleRec;
  let useTree = rtUniform.lightsCount >= ${lightTree ? TREE_MIN_LIGHTS : LIGHT_HIT_TREE_MIN_COUNT};
  var count = rtUniform.lightsCount;
  var base = 0;
  var invD = vec3f(0.0);
  if (useTree) {
    let header = rtUniform.lightChoiceTexelOffset - 1;
    count = i32(loadLightSamplingTexel(header).x);
    base = header - 2 * count;
    invD = traversalInverse(emitter.d);
  }
  var cursor = 0;
  while (cursor < count) {
    var i = cursor;${lightTree ? '\n    var leaf = -1;' : ''}
    cursor++;
    if (useTree) {
      let lo = loadLightSamplingTexel(base + 2 * i);
      let hi = loadLightSamplingTexel(base + 2 * i + 1);
      let link = i32(lo.w);
      if (intersectBox(emitter.o, lo.xyz, hi.xyz, invD, maximum) <= 0.0) {
        if (link > 0) { cursor = link; }
        continue;
      }
      // Visit all overlapping leaves. A nearer hit must not hide another.
      if (link > 0) { continue; }
      i = -link - 1;${lightTree ? '\n      leaf = i32(hi.w);' : ''}
    }
    let light: Light = analyticLights[i];
    let d = intersectLight(emitter, light, &lightSample);
${lightTree ? '' : '    lightSample.pdf *= light.selectionPmf;\n'}    if (${analyticHitInSegmentWgsl('d', 'emitter', 'maximum')}) {
${lightTree ? `      var selection = light.selectionPmf;
      if (useTree && selection > 0.0) {
        let header = loadLightSamplingTexel(rtUniform.lightChoiceTexelOffset - 1);
        selection = traverseLightTree((*path).lightTreeOrigin, 0.0, leaf, header).probability;
      }
      lightSample.pdf *= selection;
` : ''}      let misWeight = ${transparentShadows
        ? 'select(bsdfMISWeight((*path).scatteringPdf, lightSample.pdf), 1.0, (*path).scatteringIsDelta)'
        : 'bsdfMISWeight((*path).scatteringPdf, lightSample.pdf)'};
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
