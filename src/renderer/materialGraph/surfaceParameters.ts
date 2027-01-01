import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../materialLayoutSchema.js';
import type {GraphProgram} from './interpreter.js';
import {graphCategories, graphOutputs, graphPorts, GraphSource, graphTerminals, graphTypes, type GraphIR} from './ir.js';
import {terminalTypes} from './nodes.js';

const shift = 2, lanes = 1 << shift;
const offset = materialLayoutFields().find(field => field.name === 'emission')!.offset / 4;

// Parameter records only use their first vec4. Mirror four x components in
// a spare row so adjacent scalar reads share a load in the surface pass.
// Keep the original vectors for the interpreter, AOVs and inline fallback.
export function packSurfaceScalars(buffer: Float32Array, base: number, count: number) {
    // The mirror has four lanes per parameter. Reserve the next free
    // lane for an identity gain without allocating a parameter record.
    if (!count) return;
    for (let slot = 0; slot <= count; slot++) {
        const row = base + (slot >> shift) * MATERIAL_FLOAT_COUNT + offset;
        buffer[row + (slot & (lanes - 1))] = slot === count ? 1 : buffer[base + slot * MATERIAL_FLOAT_COUNT];
    }
}

// Only the queued evaluator reads the extra lane. Appending a multiply
// with a scalar parameter now generates the same shader. Keep the original
// IR and bytecode for light, shadow and inline evaluation. Folded nodes put
// their values after the authored slots, so their offsets would differ.
export function editableSurface(program: GraphProgram): GraphIR {
    const g = program.queuedSurface!;
    const count = g.parameters.length / 4;
    const last = g.terminal.length - 3;
    if (!count || count !== program.parameterWidths.length || last < 0 ||
        terminalTypes[graphTerminals[g.terminal[last]]] !== 'float') return g;
    const source = g.terminal[last + 1];
    const first = g.nodes[source * 5 + 3];
    if (graphCategories[g.nodes[source * 5]] === 'multiply' &&
        g.inputs[(first + 1) * 5 + 2] === GraphSource.Parameter) return g;

    const scalar = graphTypes.indexOf('float'), out = graphOutputs.indexOf('out');
    return {
        version: g.version,
        parameters: [...g.parameters, 1, 0, 0, 0],
        nodes: [...g.nodes, graphCategories.indexOf('multiply'), 1, scalar, g.inputs.length / 5, 2],
        inputs: [...g.inputs,
            graphPorts.indexOf('in1'), scalar, GraphSource.Node, source, g.terminal[last + 2],
            graphPorts.indexOf('in2'), scalar, GraphSource.Parameter, count, out],
        terminal: [...g.terminal.slice(0, last + 1), g.nodes.length / 5, out]
    };
}

export const surfaceScalarShader = `fn mx_scalar(base: i32, slot: i32) -> f32 {
    let p = materialsBuffer[base + (slot >> ${shift}u)];
    return vec4f(p.emission, p.emissiveMapIndex)[slot & ${lanes - 1}];
}
`;
