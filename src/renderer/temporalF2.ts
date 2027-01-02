// Experimental display-code resolve. The two unused half-float alpha lanes
// store 12 bits each, exact as integers in [-2048,2047]. Rounding after the
// half-float conversion would move some short-window codes by one.
export const captureF2 = /* wgsl */ `
  let a = vec3u(round(clamp(color.rgb,vec3f(0),vec3f(255))));
  let packed = a.x | (a.y << 8u) | (a.z << 16u);
  textureStore(colors,at,vec4f(color.rgb,f32(packed & 4095u)-2048.));
  textureStore(low,at,vec4f(base/weight,f32(packed >> 12u)-2048.));
`;

const weights = Array.from({length: 17}, (_, i) => Math.exp(-((i - 8) ** 2) / 8));
const sum = weights.reduce((x, y) => x + y);

const common = /* wgsl */ `
struct Params { size: vec2u, offset: u32, stride: u32 }
@group(0) @binding(0) var<uniform> p: Params;
const coefficients = array<f32,17>(${weights.map(x => x / sum).join(',')});

// Half-sample reflection, including images narrower than the radius.
fn reflectIndex(x: i32, n: u32) -> u32 {
  let t = u32(select(-x-1,x,x>=0)) % (2u*n);
  return min(t,2u*n-1u-t);
}
fn unpackA(code: u32) -> vec3f {
  return vec3f(vec3u(code,code >> 8u,code >> 16u) & vec3u(255u));
}
`;

export const verticalF2 = common + /* wgsl */ `
@group(0) @binding(1) var<storage,read> b: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> scratch: array<vec4f>;
@group(0) @binding(3) var colors: texture_2d<f32>;
@group(0) @binding(4) var low: texture_2d<f32>;

@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  var delta = vec3f(0);
  var center = 0u;
  for (var k = -8; k <= 8; k++) {
    let i = p.offset + reflectIndex(i32(g.y)+k,p.size.y)*p.stride + g.x;
    let at = vec2u(i%p.stride,i/p.stride);
    let packed = u32(textureLoad(colors,at,0).w+2048.) | (u32(textureLoad(low,at,0).w+2048.) << 12u);
    if (k == 0) { center = packed; }
    delta += coefficients[k+8]*(round(b[i].rgb)-unpackA(packed));
  }
  scratch[p.offset+g.y*p.stride+g.x] = vec4f(delta,f32(center));
}
`;

export const horizontalF2 = common + /* wgsl */ `
@group(0) @binding(1) var<storage,read> scratch: array<vec4f>;
@group(0) @binding(2) var<storage,read_write> output: array<vec4f>;

@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  let row = p.offset+g.y*p.stride;
  let i = row+g.x;
  var delta = vec3f(0);
  for (var k = -8; k <= 8; k++) {
    delta += coefficients[k+8]*scratch[row+reflectIndex(i32(g.x)+k,p.size.x)].rgb;
  }
  let rgb = unpackA(u32(scratch[i].w))+delta;
  output[i] = vec4f(round(clamp(rgb,vec3f(0),vec3f(255))),output[i].w);
}
`;
