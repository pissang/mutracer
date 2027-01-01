import {MATERIAL_FLOAT_COUNT, MATERIAL_LAYOUT, materialLayoutFields} from '../materialLayoutSchema.js';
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

const scalar = graphTypes.indexOf('float'), out = graphOutputs.indexOf('out');
const biases = lanes - 1;

// A static queue uses one free mirror row. Runtime editing can also read
// four unused rows of the first parameter, even before the first addition.
const editRows = MATERIAL_LAYOUT.slice(4, 8);
const editOffset = materialLayoutFields().find(field => field.name === editRows[0].fields[0].name)!.offset / 4;
const editBiases = editRows.length * lanes - 1;

// Use only a contiguous suffix of the graph, so adding neutral operations
// never moves an intermediate that another terminal or node consumes.
function offsetGroup(program: GraphProgram, editing = false) {
    const g = program.queuedSurface!;
    const count = g.parameters.length / 4, last = g.terminal.length - 3;
    if (!count || count !== program.parameterWidths.length || last !== 0 ||
        terminalTypes[graphTerminals[g.terminal[last]]] !== 'float') return;
    let node = g.terminal[last + 1], slot = count;
    if (node !== g.nodes.length / 5 - 1) return;
    if (editing && (g.nodes[node * 5 + 2] !== scalar || g.terminal[2] !== out)) return;
    const matches = (category: 'add' | 'multiply') => {
        const first = g.nodes[node * 5 + 3] * 5;
        return node > 0 && (!editing || (g.nodes[(node - 1) * 5 + 2] === scalar && g.inputs[first + 4] === out)) &&
            graphCategories[g.nodes[node * 5]] === category && g.nodes[node * 5 + 2] === scalar &&
            g.inputs[first] === graphPorts.indexOf('in1') && g.inputs[first + 5] === graphPorts.indexOf('in2') &&
            g.inputs[first + 2] === GraphSource.Node && g.inputs[first + 3] === node - 1 &&
            g.inputs[first + 7] === GraphSource.Parameter && g.inputs[first + 8] === slot - 1;
    };
    const gain = matches('multiply');
    if (gain) { node--; slot--; }
    const end = slot;
    while (matches('add')) { node--; slot--; }
    if (editing) {
        const used = (end - slot) % (editBiases + 1);
        return {start: end - used, used, gain, row: 0};
    }
    if (slot === end) return;
    const used = 1 + (end - slot - 1) % biases;
    const start = end - used;
    // Leave space for every original scalar plus the existing identity
    // gain, even when all lanes are populated. Never allocate a record.
    const row = ((start + lanes) >> shift) + 1;
    if (row > start) return;
    return {start, used, gain, row};
}

export function packSurfaceOffsets(buffer: Float32Array, base: number, program: GraphProgram) {
    for (const editing of [false, true]) {
        const group = offsetGroup(program, editing);
        if (!group) continue;
        const {start, used, gain} = group;
        const row = base + (editing ? editOffset : group.row * MATERIAL_FLOAT_COUNT + offset);
        const capacity = editing ? editBiases : biases;
        for (let i = 0; i < capacity; i++) buffer[row + i] = i < used ? buffer[base + (start + i) * MATERIAL_FLOAT_COUNT] : 0;
        buffer[row + capacity] = gain ? buffer[base + (start + used) * MATERIAL_FLOAT_COUNT] : 1;
    }
}

export function editingScalarPrefix(program: GraphProgram): GraphIR | undefined {
    const group = offsetGroup(program, true);
    if (!group) return;
    const g = program.queuedSurface!;
    const keep = g.nodes.length / 5 - group.used - Number(group.gain);
    if (keep === g.nodes.length / 5) return g;
    return {...g, terminal: [g.terminal[0], keep - 1, out],
        nodes: g.nodes.slice(0, keep * 5), inputs: g.inputs.slice(0, g.nodes[keep * 5 + 3] * 5)};
}

// Only the queued evaluator reads the neutral lanes. Keep the original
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
    const group = offsetGroup(program);
    if (!group && graphCategories[g.nodes[source * 5]] === 'multiply' &&
        g.inputs[(first + 1) * 5 + 2] === GraphSource.Parameter) return g;

    const terminal = g.terminal.slice();
    const keep = group ? source + 1 - group.used - Number(group.gain) : g.nodes.length / 5;
    const nodes = g.nodes.slice(0, keep * 5);
    const inputs = g.inputs.slice(0, group ? g.nodes[keep * 5 + 3] * 5 : g.inputs.length);
    const parameters = g.parameters.slice();
    function append(category: 'add' | 'multiply', slot: number) {
        nodes.push(graphCategories.indexOf(category), 1, scalar, inputs.length / 5, 2);
        inputs.push(graphPorts.indexOf('in1'), scalar, GraphSource.Node, terminal[last + 1], terminal[last + 2],
            graphPorts.indexOf('in2'), scalar, GraphSource.Parameter, slot, out);
        terminal[last + 1] = nodes.length / 5 - 1;
        terminal[last + 2] = out;
        while (parameters.length <= slot * 4) parameters.push(0, 0, 0, 0);
    }
    if (group) {
        // Rebuild the suffix in authored order. Combining offsets on the
        // CPU would change floating-point rounding at intermediate nodes.
        terminal[last + 1] = keep - 1;
        terminal[last + 2] = g.inputs[inputs.length + 4];
        for (let i = 0; i < biases; i++) append('add', group.row * lanes + i);
    }
    append('multiply', group ? group.row * lanes + biases : count);
    return {version: g.version, parameters, nodes, inputs, terminal};
}

export const surfaceScalarShader = `fn mx_scalar(base: i32, slot: i32) -> f32 {
    let p = materialsBuffer[base + (slot >> ${shift}u)];
    return vec4f(p.emission, p.emissiveMapIndex)[slot & ${lanes - 1}];
}
`;

// Keep the operations in the original expression order. A variable-length
// loop can change intermediate rounding even with identical operands.
export const scalarTailShader = /* wgsl */ `
fn mx_tail(base: i32, initial: f32) -> f32 {
  let p = materialsBuffer[base];
  var value = initial;
  ${editRows.map((row,i) => 'let r' + i + ' = vec4f(' + row.fields.map(field => 'p.' + field.name).join(', ') + ');').join('\n  ')}
  ${Array.from({length: editBiases}, (_,i) => 'value += r' + (i >> 2) + '.' + 'xyzw'[i % 4] + ';').join('\n  ')}
  return value * r${editRows.length - 1}.w;
}
`;
