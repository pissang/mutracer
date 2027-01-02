@group(0) @binding(0) var<storage, read> source: array<vec4f>;
@group(0) @binding(1) var<storage, read_write> reconstructed: array<vec4f>;
@group(0) @binding(2) var<uniform> size: vec4u;
@compute @workgroup_size(8, 8)
fn main(@builtin(global_invocation_id) id: vec3u) {
    if any(id.xy >= size.xy) { return; }
    let index = id.y * size.x + id.x;
    let opposite = (size.y - 1u - id.y) * size.x + id.x;
    reconstructed[opposite] = source[index];
}
