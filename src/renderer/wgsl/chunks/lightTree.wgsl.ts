import {LIGHT_CHOICE_ANALYTIC, TREE_MIN_LIGHTS, TREE_TEXELS} from '../../lightConstants.js';

export const lightTreeWgsl = /* wgsl */ `
// Average two normalized proposals, one favoring the near side of each
// cluster, one the far side. Distance is softened inside the bounding
// sphere. Distant radiance has no inverse-square term.
fn treeScores(address: i32, info: vec4f, point: vec3f) -> vec2f {
  let bound = loadLightSamplingTexel(address);
  if (bound.w < 0.0) { return vec2f(info.x); }
  let delta = point - bound.xyz;
  let d = length(delta);
  let r = bound.w;
  let distances = max(vec2f(max(d - r, 0.5 * r), d + r), vec2f(1e-8));
  var energy = info.x;
  if (info.z > 0.0 && d > r) {
    let cone = loadLightSamplingTexel(address + 2);
    let c = clamp(dot(delta, cone.xyz) / d, -1.0, 1.0);
    let s = r / d;
    let a = sqrt(max(0.0, 1.0 - s*s));
    let best = select(c*a + s*sqrt(max(0.0, 1.0 - c*c)), 1.0, c >= a);
    let spot = select(smoothstep(cone.w, max(info.w, cone.w + 1e-6), best), 1.0, info.w <= cone.w + 1e-6);
    let falloff = select(spot, max(best, 0.0), info.w < 0.0);
    // Retain support near hard cutoffs, even with rounded frames.
    energy *= max(0.001, select(0.0, info.z * falloff, best >= cone.w));
  }
  return vec2f(energy) / (distances * distances);
}

// A negative leaf requests sampling. For hit MIS replay the same branch
// probabilities using the preorder ordinal stored in the intersection leaf.
fn traverseLightTree(point: vec3f, random: f32, leaf: i32, header: vec4f) -> LightChoice {
  let base = i32(header.y);
  var pmf = header.z;
  var u = random;
  var node = 0;
  var info = loadLightSamplingTexel(base + 1);
  while (info.y > 0.0) {
    let right = i32(info.y);
    let l = base + ${TREE_TEXELS} * (node + 1);
    let r = base + ${TREE_TEXELS} * right;
    let li = loadLightSamplingTexel(l + 1);
    let ri = loadLightSamplingTexel(r + 1);
    let x = treeScores(l, li, point);
    let y = treeScores(r, ri, point);
    let total = x + y;
    let byPower = li.x / max(li.x + ri.x, 1e-30);
    let p = select(vec2f(byPower), x / max(total, vec2f(1e-30)), total > vec2f(1e-30));
    var left = 0.5 * (p.x + p.y);
    if (li.x > 0.0 && ri.x > 0.0) {
      // A wide cluster can contain beams aimed away from its center.
      // Keep a power component to limit variance from that approximation.
      if (li.z > 0.0 || ri.z > 0.0) { left = mix(left, byPower, 0.1); }
      left = clamp(left, 1e-6, 1.0 - 1e-6);
    }
    let takeLeft = select(u < left || left == 1.0, (leaf < right), leaf >= 0);
    let probability = select(1.0 - left, left, takeLeft);
    pmf *= probability;
    u = (u - select(left, 0.0, takeLeft)) / max(probability, 1e-30);
    node = select(right, node + 1, takeLeft);
    info = select(ri, li, takeLeft);
  }
  return LightChoice(pmf, 0, ${LIGHT_CHOICE_ANALYTIC}, -1 - i32(info.y));
}
`;

export const spatialChoiceWgsl = /* wgsl */ `fn selectLightChoice(random: f32, tableOffset: i32, count: i32) -> LightChoice {
  let scaled = random * f32(count);
  var column = min(i32(scaled), count - 1);
  var coin = fract(scaled);
  if (tableOffset == 0 && rtUniform.lightsCount >= ${TREE_MIN_LIGHTS}) {
    let header = loadLightSamplingTexel(rtUniform.lightChoiceTexelOffset - 1);
    // Start the smaller interval at zero to keep its precision. Defer the
    // descent until after graph pre-evaluation, which needs only mesh IDs.
    let treeFirst = header.z < header.w;
    if (select(random >= header.w, random < header.z, treeFirst)) {
      let u = (random - select(header.w, 0.0, treeFirst)) / header.z;
      return LightChoice(u, 0, ${LIGHT_CHOICE_ANALYTIC}, -1);
    }
    // Multiplying the residual by a million mesh entries can exhaust its
    // mantissa. Use separate draws for the column and coin, reproducible
    // at the graph site without advancing the sequential random stream.
    let key = sampleSeed(sampleSeed(samplingPixel.x, samplingPixel.y), pixelSampleIndex);
    let seed = sampleSeed(key, bitcast<u32>(random));
    // The catcher table follows the conditional alias table. Reject the
    // incomplete range so every column has the same number of keys.
    let size = u32(rtUniform.shadowCatcherChoiceOffset);
    let remainder = (0u - size) % size;
    var draw = seed;
    var retry = 0u;
    while (draw < remainder) {
      retry++;
      draw = sampleSeed(seed, retry);
    }
    column = i32(draw % size);
    coin = f32(sampleHash(seed) >> 8u) * (1.0 / 16777216.0);
  }
  let entry = getLightChoiceFromTable(tableOffset, column);
  let index = select(entry.aliasIndex, column, coin < entry.probability);
  return getLightChoiceFromTable(tableOffset, index);
}

`;
