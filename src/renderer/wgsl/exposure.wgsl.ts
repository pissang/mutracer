// One workgroup owns the histogram. Interpolate adjacent bins to avoid stepping on flat walls.
export function exposureShader(buffer: boolean, withDepth = !buffer) {
  return `
@group(0) @binding(0) ${buffer ? 'var<storage, read> image: array<vec4f>;' : 'var image: texture_2d<f32>;'}
@group(0) @binding(1) var<storage, read_write> p: array<f32>;
${!withDepth ? '' : '@group(0) @binding(2) var depth: texture_2d<f32>;'}
var<workgroup> bins: array<atomic<u32>, 256>;
@compute @workgroup_size(256)
fn main(@builtin(local_invocation_index) lane: u32) {
  let size = ${buffer ? 'vec2u(u32(p[0]), u32(p[1]))' : 'textureDimensions(image)'};
  for (var i = lane; i < 4096u; i += 256u) {
    let uv = (vec2f(f32(i%64u), f32(i/64u)) + 0.5)/64.;
    let xy = vec2u(uv * vec2f(size));
    let rgb = ${buffer ? 'image[(size.y - 1u - xy.y) * size.x + xy.x].rgb / p[15]' : 'textureLoad(image, xy, 0).rgb'};
    let y = dot(rgb, vec3f(.2126,.7152,.0722));
    if (!(y > 0.)) { continue; }
    let d = uv - vec2f(p[2],p[3]);
    var w = .18 + exp(-p[4]*dot(d,d));
    ${!withDepth ? '' : `if (p[5] > 0.) {
      let z = textureLoad(depth, vec2u(uv*vec2f(textureDimensions(depth))), 0).x;
      w *= 1. + .6 * exp(-8.*abs(z/p[5]-1.));
    }`}
    let b = clamp(log2(y)*8.+128.,0.,254.);
    let n = u32(round(w * 4096.));
    let hi = u32(round(fract(b)*f32(n)));
    atomicAdd(&bins[u32(b)],n-hi);
    atomicAdd(&bins[u32(b)+1u],hi);
  }
  workgroupBarrier();
  if (lane != 0u) { return; }
  var total = 0.;
  for(var j=0u;j<256u;j++){ total += f32(atomicLoad(&bins[j])); }
  if (total == 0.) { return; }
  var sum = 0.; var top = 0.; var c = 0.;
  for(var j=0u;j<256u;j++){
    let next = c + f32(atomicLoad(&bins[j])) / total;
    let ev = (f32(j)-128.)/8.;
    sum += ev * (clamp(next,.05,.98)-clamp(c,.05,.98));
    top += ev * (clamp(next,.9,.99)-clamp(c,.9,.99));
    c = next;
  }
  let mid = log2(.18)-sum/.93;
  let goal = clamp(mid - p[6]*max(0.,mid+top/.09-3.) + p[7],p[8],p[9]);
  let diff = goal-p[10];
  let rate = select(p[12],p[11],diff<0.);
  let step = min(rate*p[13], max(0.,abs(diff)-.025)*(1.-exp(-rate*p[13])));
  p[10] = select(clamp(p[10]+sign(diff)*step,p[8],p[9]),goal,p[14]>0.);
}`;
}
