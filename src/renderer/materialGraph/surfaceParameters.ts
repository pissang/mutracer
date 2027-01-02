import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../materialLayoutSchema.js';

const shift = 2, lanes = 1 << shift;
const offset = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;

// Parameter records only use their first vec4. Mirror four x components in
// a spare row so adjacent scalar reads share a load in the surface pass.
// Keep the original vectors for the interpreter, AOVs and inline fallback.
export function packSurfaceScalars(buffer: Float32Array, base: number, count: number) {
    for (let slot = 0; slot < count; slot++) {
        const row = base + (slot >> shift) * MATERIAL_FLOAT_COUNT + offset;
        buffer[row + (slot & (lanes - 1))] = buffer[base + slot * MATERIAL_FLOAT_COUNT];
    }
}

export const surfaceScalarShader = `fn mx_scalar(base: i32, slot: i32) -> f32 {
    let p = materialsBuffer[base + (slot >> ${shift}u)];
    return vec4f(p.emission, p.emissiveMapIndex)[slot & ${lanes - 1}];
}
`;
