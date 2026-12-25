struct Params {
    inputSize: vec2u,
    recordVectors: u32,
    reset: u32,
    samples: u32,
    pad0: u32,
    pad1: u32,
    pad2: u32,
}
@group(0) @binding(0) var<uniform> params: Params;
@group(0) @binding(1) var color: texture_2d<f32>;
@group(0) @binding(2) var diffuse: texture_2d<f32>;
@group(0) @binding(3) var specular: texture_2d<f32>;
@group(0) @binding(4) var normalRoughness: texture_2d<f32>;
@group(0) @binding(5) var depth: texture_2d<f32>;
@group(0) @binding(6) var motion: texture_2d<f32>;
@group(0) @binding(7) var<storage, read> records: array<vec4f>;
@group(0) @binding(8) var<storage, read_write> colorOut: array<vec4f>;
@group(0) @binding(9) var<storage, read_write> diffuseOut: array<f32>;
@group(0) @binding(10) var<storage, read_write> specularOut: array<f32>;
@group(0) @binding(11) var<storage, read_write> normalOut: array<f32>;
@group(0) @binding(12) var<storage, read_write> roughnessOut: array<f32>;
@group(0) @binding(13) var<storage, read_write> depthOut: array<f32>;
@group(0) @binding(14) var<storage, read_write> motionOut: array<f32>;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if any(id.xy >= params.inputSize) { return; }
    let pixel = vec2i(id.xy);
    let index = id.y * params.inputSize.x + id.x;
    let source = (params.inputSize.y - 1u - id.y) * params.inputSize.x + id.x;
    let center = records[source * params.recordVectors];
    let rgba = textureLoad(color, pixel, 0);
    colorOut[index] = vec4f(rgba.rgb, select(center.a, rgba.a, params.samples > 1u));
    let diffuseValue = textureLoad(diffuse, pixel, 0).rgb;
    let specularValue = textureLoad(specular, pixel, 0).rgb;
    let normalValue = textureLoad(normalRoughness, pixel, 0);
    let linearDepth = textureLoad(depth, pixel, 0).r;
    var motionValue = textureLoad(motion, pixel, 0).rgb;
    if (linearDepth <= 0.) {
        // As on WebGPU, a miss can warp color but cannot validate a depth test.
        motionValue = vec3f(select(motionValue.xy, vec2f(0.), params.reset != 0u), -3.402823466e38);
    }
    for (var channel = 0u; channel < 3u; channel++) {
        diffuseOut[index * 3u + channel] = saturate(diffuseValue[channel]);
        specularOut[index * 3u + channel] = saturate(specularValue[channel]);
        normalOut[index * 3u + channel] = normalValue[channel];
        motionOut[index * 3u + channel] = motionValue[channel];
    }
    roughnessOut[index] = saturate(normalValue.a);
    depthOut[index] = linearDepth;
}
