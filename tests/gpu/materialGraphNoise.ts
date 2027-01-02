import {noiseShader} from '../../src/renderer/materialGraph/noiseShader.js';
import {runVec4Shader} from './runVec4Shader.js';

// Check every channel count in 2D and 3D. Fractal pairs and fourth channels
// use an offset point, including at subsequent octaves.
export async function checkMaterialGraphNoise() {
    const samples = /* wgsl */ `
@group(0) @binding(0) var<storage, read_write> results: array<vec4f>;
@compute @workgroup_size(1) fn main(@builtin(global_invocation_id) id: vec3u) {
  let i = i32(id.x);
  let width = 1 + i % 4;
  let dim = 2 + (i / 4) % 2;
  let fractal = (i / 8) % 2 == 1;
  let p = vec3f(-9.1, 2.3, -6.2) + f32(i / 16) * vec3f(0.17, -0.23, 0.019);
  results[i] = mx_noise_octaves(p, dim, width, fractal, select(1, 4, fractal), 1.97, 0.47);
}`;
    const count = 4096;
    const reference = await runVec4Shader(count, noiseShader() + samples);
    for (const mode of ['flat', 'sharedHash'] as const) {
        const actual = await runVec4Shader(count, noiseShader(false, mode) + samples);
        actual.forEach((value, i) => {
            if (!(Math.abs(value - reference[i]) <= 1e-6)) {
                throw Error(`Perlin ${mode} component ${i} expected ${reference[i]}, got ${value}`);
            }
        });
    }
}
