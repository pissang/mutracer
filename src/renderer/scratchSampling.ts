/** Generate sampling wrappers; shader callers always use these explicit names. */
export function scratchWGSLFunctions(
  textures: readonly string[],
  samplers: readonly string[],
  scratch = false
) {
  return textures.map((name, index) => /* wgsl */ `
fn ${name}Region() -> vec2u {
  return ${scratch ? `imageRegions[${index}].xy` : `textureDimensions(${name})`};
}
fn load_${name}(pixel: vec2i, level: i32) -> vec4f {
  ${scratch ? `if (any(pixel < vec2i(0)) || any(pixel >= vec2i(${name}Region()))) { return vec4f(0.0); }` : ''}
  return textureLoad(${name}, pixel, level);
}
${samplers.map(sampler => /* wgsl */ `
fn sample_${name}_${sampler}(coord: vec2f) -> vec4f {
  ${scratch ? /* wgsl */ `
  let physicalSize = textureDimensions(${name});
  if (all(physicalSize == ${name}Region())) { return textureSampleLevel(${name}, ${sampler}, coord, 0.0); }
  let pixel = clamp(coord * vec2f(${name}Region()), vec2f(0.5), vec2f(${name}Region()) - vec2f(0.5));
  return textureSampleLevel(${name}, ${sampler}, pixel / vec2f(physicalSize), 0.0);`
  : `return textureSample(${name}, ${sampler}, coord);`}
}`).join('')}`).join('');
}
