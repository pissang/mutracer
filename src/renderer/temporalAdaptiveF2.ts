// All radii are measured in exported pixels. Pair opposite taps and bake the
// coefficients into the shader, keeping narrow crops on the reflected path.
function taps(wide: number, narrow: number, body: string) {
  const kernel = (sigma: number) => {
    const a = Array.from({length: 4 * sigma + 1}, (_, k) => Math.exp(-.5 * (k / sigma) ** 2));
    const sum = 2 * a.reduce((x, y) => x + y) - 1;
    return a.map(v => v / sum);
  };
  const small = kernel(narrow);
  return kernel(wide).map((weight, k) => `{
    let a = at(-${k});
    let b = at(${k});
    const WIDE = ${weight};
    const NARROW = ${small[k] ?? '0.0'};
    const PAIR = ${k !== 0};
    const INNER = ${k < small.length};
    ${body}
  }`).join('\n');
}

const common = /* wgsl */ `
struct Params {
  size: vec2u, offset: u32, stride: u32,
  pending: u32, left: u32, right: u32, flush: u32,
}
@group(0) @binding(0) var<uniform> p: Params;
var<private> pos: vec2i;
fn reflectIndex(x: i32,n: u32) -> u32 {
  let t = u32(select(-x-1,x,x>=0));
  if (t<n) { return t; }
  let r = t%(2u*n);
  return min(r,2u*n-1u-r);
}
fn index(q: vec2i) -> u32 {
  return p.offset + reflectIndex(q.y,p.size.y)*p.stride + reflectIndex(q.x,p.size.x);
}
fn y(rgb: vec3f) -> f32 { return dot(rgb,vec3f(.2126,.7152,.0722)); }
fn sq(v: f32) -> f32 { return v*v; }
`;
const vertical = common + 'fn at(k:i32) -> u32 { return index(pos+vec2i(0,k)); }\n';
const horizontal = common + 'fn at(k:i32) -> u32 { return index(pos+vec2i(k,0)); }\n';
const start = /* wgsl */ `
@compute @workgroup_size(8,8) fn main(@builtin(global_invocation_id) g: vec3u) {
  if (any(g.xy >= p.size)) { return; }
  pos = vec2i(g.xy);
  let i = at(0);
`;

// Filter both the signed display difference and the long-window luminance.
export const adaptiveVertical = vertical + /* wgsl */ `
@group(0) @binding(1) var<storage,read> base: array<vec4f>;
@group(0) @binding(2) var colors: texture_2d<f32>;
@group(0) @binding(3) var low: texture_2d<f32>;
@group(0) @binding(4) var<storage,read_write> small: array<vec4f>;
@group(0) @binding(5) var<storage,read_write> large: array<vec4f>;
fn shortAt(j:u32) -> vec3f {
  let q = vec2u(j%p.stride,j/p.stride);
  let code = u32(textureLoad(colors,q,0).w+2048.) | (u32(textureLoad(low,q,0).w+2048.) << 12u);
  return vec3f(vec3u(code,code >> 8u,code >> 16u) & vec3u(255u));
}
${start}
  var v = vec4f(0);
  var l = 0.;
  ${taps(6,2,`
    let ba = round(base[a].rgb);
    var rgb = ba;
    if (PAIR) { rgb += round(base[b].rgb); }
    l += WIDE*y(rgb);
    if (INNER) {
      var short = shortAt(a);
      if (PAIR) { short += shortAt(b); }
      v += NARROW*vec4f(short-rgb,y(rgb));
    }`)}
  small[i] = v;
  large[i] = vec4f(shortAt(i),l);
}`;

export const adaptiveHorizontal = horizontal + /* wgsl */ `
@group(0) @binding(1) var<storage,read> base: array<vec4f>;
@group(0) @binding(2) var<storage,read> small: array<vec4f>;
@group(0) @binding(3) var<storage,read> large: array<vec4f>;
@group(0) @binding(4) var<storage,read> previous: array<vec4f>;
@group(0) @binding(5) var<storage,read_write> moments: array<vec4f>;
@group(0) @binding(6) var<storage,read_write> tensor: array<vec4f>;
@group(0) @binding(7) var<storage,read_write> high: array<vec4f>;
fn sampleY(x:i32,z:i32) -> f32 { return y(large[index(pos+vec2i(x,z))].rgb); }
${start}
  var v = vec4f(0);
  var l = 0.;
  ${taps(6,2,`
    var pair = large[a].w;
    if (PAIR) { pair += large[b].w; }
    l += WIDE*pair;
    if (INNER) {
      var s = small[a];
      if (PAIR) { s += small[b]; }
      v += NARROW*s;
    }`)}
  let rgb = round(base[i].rgb);
  let h = large[i].rgb-rgb-v.rgb;
  let r = y(h);
  let tl = sampleY(-1,-1); let tr = sampleY(1,-1);
  let bl = sampleY(-1,1); let br = sampleY(1,1);
  let dx = ((tr-tl)+(br-bl)+2.*(sampleY(1,0)-sampleY(-1,0)))*.125;
  let dy = ((bl-tl)+(br-tr)+2.*(sampleY(0,1)-sampleY(0,-1)))*.125;
  high[i] = vec4f(h,0);
  moments[i] = vec4f(y(rgb),sq(y(rgb)-l),sq(r),sq(y(rgb)-v.w));
  tensor[i] = vec4f(dx*dx,dy*dy,dx*dy,r*y(previous[i].rgb));
}`;

const statistics = taps(5,3,`
  var m = moments[a];
  if (PAIR) { m += moments[b]; }
  broad += WIDE*m.xy;
  if (INNER) {
    var t = tensor[a];
    if (PAIR) { t += tensor[b]; }
    fine += NARROW*m.zw;
    gradients += NARROW*t;
  }`);
const accumulate = /* wgsl */ `
  var broad = vec2f(0);
  var fine = vec2f(0);
  var gradients = vec4f(0);
  ${statistics}
`;

export const adaptiveStatistics = vertical + /* wgsl */ `
@group(0) @binding(1) var<storage,read> moments: array<vec4f>;
@group(0) @binding(2) var<storage,read> tensor: array<vec4f>;
@group(0) @binding(3) var<storage,read_write> vMoments: array<vec4f>;
@group(0) @binding(4) var<storage,read_write> vTensor: array<vec4f>;
${start}
  ${accumulate}
  vMoments[i] = vec4f(broad,fine);
  vTensor[i] = gradients;
}`;

// A guide is (minor gradient RMS, residual RMS, texture RMS, correlation
// with the left neighbor). Only the center's RGB residual is ever added.
export const adaptiveResolve = horizontal + /* wgsl */ `
@group(0) @binding(1) var<storage,read> moments: array<vec4f>;
@group(0) @binding(2) var<storage,read> tensor: array<vec4f>;
@group(0) @binding(3) var<storage,read> high: array<vec4f>;
@group(0) @binding(4) var<storage,read_write> previous: array<vec4f>;
@group(0) @binding(5) var<storage,read_write> center: array<vec4f>;
@group(0) @binding(6) var<storage,read_write> left: array<vec4f>;
@group(0) @binding(7) var<storage,read_write> output: array<vec4f>;
fn rescue(c: vec3f,n: vec3f,agreement: f32) -> f32 {
  let m = min(c,n);
  let strong = smoothstep(1.05,1.9,m.x)*smoothstep(4.5,7.5,m.y);
  let weak = smoothstep(1.,1.9,m.x)*smoothstep(2.5,5.,m.z)*agreement;
  return max(strong,weak);
}
${start}
  let c = center[i];
  var next = vec4f(0);
  var prior = 0.;
  if (p.flush == 0u) {
    ${accumulate}
    let bright = smoothstep(55.,85.,broad.x);
    prior = smoothstep(12.-10.*bright,20.-16.*bright,sqrt(broad.y));
    let spread = length(vec2f(gradients.x-gradients.y,2.*gradients.z));
    let minor = sqrt(max(0.,.5*(gradients.x+gradients.y-spread)));
    let power = sqrt(fine.x);
    next = vec4f(minor,power,sqrt(fine.y),gradients.w/(.04+power*c.y));
  }
  if (p.pending != 0u) {
    let count = max(1u,p.left+p.right);
    let agreement = smoothstep(.15,.6,(c.w*f32(p.left)+next.w*f32(p.right))/f32(count));
    let h = previous[i];
    var weight = h.w;
    if (p.left != 0u) { weight = max(weight,rescue(c.xyz,left[i].xyz,agreement)); }
    if (p.right != 0u) { weight = max(weight,rescue(c.xyz,next.xyz,agreement)); }
    let rgb = round(output[i].rgb)+h.rgb*weight;
    output[i] = vec4f(round(clamp(rgb,vec3f(0),vec3f(255))),output[i].w);
  }
  left[i] = c;
  center[i] = next;
  previous[i] = vec4f(high[i].rgb,prior);
}`;
