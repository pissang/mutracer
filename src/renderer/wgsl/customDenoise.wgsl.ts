export function resampleDenoiseLayer(name: string) { return /* wgsl */ `
fn resample_${name}(coord: vec2f) -> vec4f {
  let size = vec2i(${name}Region());
  let pixel = coord * vec2f(size) - 0.5;
  let p = vec2i(floor(pixel));
  let f = fract(pixel);
  let limit = size - 1;
  let a = load_${name}(clamp(p, vec2i(0), limit), 0);
  let b = load_${name}(clamp(p + vec2i(1, 0), vec2i(0), limit), 0);
  let c = load_${name}(clamp(p + vec2i(0, 1), vec2i(0), limit), 0);
  let d = load_${name}(clamp(p + vec2i(1), vec2i(0), limit), 0);
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}`; }

/** Apply a filtered beauty correction to HDR layers; all display composition stays in composeMain. */
export function createDenoiseLayersMain(resampled = false) {
  const read = (name: string) => resampled ? `resample_${name}(uv2)` : `load_${name}(uv, 0)`;
  const source = resampled ? ['originalTex', 'foregroundTex', 'backgroundTex'].map(resampleDenoiseLayer).join('\n') : '';
  const main = /* wgsl */ `
let original = ${read('originalTex')}.rgb;
let filtered = load_filteredTex(uv, 0).rgb;
let foreground = ${read('foregroundTex')};
let background = ${read('backgroundTex')};
// Keep an identity filter exact, including zero channels and coverage.
var filteredForeground = foreground;
var filteredBackground = background;
if (any(filtered != original)) {
  let usable = abs(original) > vec3f(0.000001);
  let denominator = select(vec3f(1.0), original, usable);
  let scale = select(vec3f(1.0), filtered / denominator, usable);
  let residual = select(filtered - original, vec3f(0.0), usable);
  filteredForeground = vec4f(foreground.rgb * scale + residual, foreground.a);
  // The catcher background layer stores premultiplied radiance.
  filteredBackground = vec4f(background.rgb * scale + residual * background.a, background.a);
}
output.foreground = filteredForeground;
output.background = filteredBackground;
`;
  return {source, main};
}

export const customDenoiseLayersMain = createDenoiseLayersMain().main;

/** Custom output alpha is ignored; retain the input composition's coverage. */
export const customDenoiseCoverageMain = /* wgsl */ `
if (globalId.x >= u32(imageSize.x) || globalId.y >= u32(imageSize.y)) { return; }
let index = globalId.x + globalId.y * u32(imageSize.x);
out_color[index] = vec4f(in_filtered[index].rgb, in_original[index].a);
`;
