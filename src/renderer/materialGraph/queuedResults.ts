import {graphTerminals, type GraphIR} from './ir.js';
import {terminalTypes, width} from './nodes.js';

// These fields share the histogram scratch and stay present across edits.
export const commonResults = ['baseColor', 'specularRoughness'];

// Keep the two pre-shading normals intact even when a graph writes both normal outputs.
export function queuedResults(fields: string[], frames: boolean, compactHit = false) {
    const vectors: string[] = [], scalars: string[] = [];
    for (const name of graphTerminals) {
        if (commonResults.includes(name) || !fields.includes(name)) continue;
        if (width(terminalTypes[name]) === 1) scalars.push(name);
        else vectors.push(name);
    }
    // A scalar fits the tail of each aligned vec3. Additional scalars
    // occupy consecutive words before the 16-byte aligned continuation.
    let members = '';
    for (let i = 0; i < vectors.length; i++) {
        members += 'out_' + vectors[i] + ': vec3f, ';
        if (i < scalars.length) members += 'out_' + scalars[i] + ': f32, ';
    }
    for (let i = vectors.length; i < scalars.length; i++) members += 'out_' + scalars[i] + ': f32, ';
    // Without tangent frames, two scalar results can follow by/layer or source/layer.
    // A vector instead starts a fresh aligned row.
    const free = vectors.length || (compactHit ? 3 : frames ? 0 : 2);
    const rows = vectors.length + Math.ceil(Math.max(0, scalars.length - free) / 4);
    return {members, bytes: rows * 16};
}

export function resultSlot(name: string, hit: string, output: string) {
    if (name === 'baseColor') return output + '.color';
    if (name === 'specularRoughness') return output + '.roughness';
    return hit + '.out_' + name;
}

export function terminalNames(graph: GraphIR) {
    const names: string[] = [];
    for (let i = 0; i < graph.terminal.length; i += 3) names.push(graphTerminals[graph.terminal[i]]);
    return names;
}

// In fixed Web programs each material has a dynamic terminal mask. Reserve
// weight outputs only where alignment already pays for the extra words.
export function editableResults(structures: GraphIR[], frames: boolean, compactHit = false) {
    const slots = commonResults.slice();
    const fields = structures.flatMap(terminalNames);
    const {bytes} = queuedResults(fields, frames, compactHit);
    for (const name of ['specularWeight', 'baseWeight']) {
        if (queuedResults([...fields, name], frames, compactHit).bytes !== bytes) continue;
        fields.push(name);
        slots.push(name);
    }
    return slots;
}
