import {describe, expect, it} from 'vitest';
import MaterialGraph, {type MaterialGraphNode} from '../../src/scene/MaterialGraph.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {generateGraphIR} from '../../src/renderer/materialGraph/generate.js';
import {buildGraphProgram, GraphOp, GRAPH_INSTRUCTION_FLOATS} from '../../src/renderer/materialGraph/interpreter.js';
import {optimizeEntry} from '../../src/renderer/materialGraph/optimize.js';
import {RAMP_EASE, RAMP_LINEAR, SCALE_CHAIN, SLOPE} from '../../src/renderer/materialGraph/bytecode.js';

const link = (node: string, type: 'float' | 'vector3' | 'color3' = 'float') => ({connection: {node}, type});
function compile(nodes: MaterialGraphNode[], terminal: string, node: string) {
    const graph = normalizeGraph(new MaterialGraph({nodes, terminal: {[terminal]: {node}}}));
    expect(graph.diagnostics).toEqual([]);
    const ir = flattenGraph(graph), {program} = buildGraphProgram(ir);
    expect(program?.directOperands).toBe(true);
    const {parameters} = generateGraphIR(ir), slots: number[][] = [];
    for (let i = 0; i < parameters.length; i += 4) slots.push(parameters.slice(i, i + 4));
    const code = optimizeEntry(program!.surface.instructions, slots, [0], program!.registers);
    const rows = [];
    for (let i = 0; i < code.length; i += GRAPH_INSTRUCTION_FLOATS) rows.push(code.slice(i, i + GRAPH_INSTRUCTION_FLOATS));
    return rows;
}

describe('packing direct graph entries', () => {
    for (const curve of ['clamp', 'smoothstep']) it('retains the ramp controls for ' + curve, () => {
        const rows = compile([
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'c', category: 'convert', type: 'color3', inputs: {in: link('p', 'vector3')}},
            {id: 'l', category: 'luminance', type: 'color3', inputs: {in: link('c', 'color3')}},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: link('l', 'color3'), index: {value: 2}}},
            {id: 'r', category: 'remap', type: 'float', inputs: {in: link('x'), inlow: {value: .2}, inhigh: {value: .7}}},
            {id: 't', category: curve, type: 'float', inputs: {in: link('r')}},
            {id: 'm', category: 'mix', type: 'color3', inputs: {mix: link('t'), bg: {value: [.3, .4, .5]}, fg: {value: [1, .6, .1]}}}
        ], 'baseColor', 'm');
        expect(rows.map(r => r[0])).toEqual([GraphOp.Geometry, GraphOp.Luminance, GraphOp.Remap, GraphOp.Store]);
        expect(rows[1][3] & 15).toBe(1);
        expect(rows[2][1]).toBe(curve === 'clamp' ? RAMP_LINEAR : RAMP_EASE);
        expect(rows[2].slice(4, 13).every(x => x >= 0)).toBe(true);
    });

    it('retains the order of independent height samples and successive scales', () => {
        const rows = compile([
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'n', category: 'normal', type: 'vector3'},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: link('p', 'vector3'), index: {value: 0}}},
            {id: 'y', category: 'extract', type: 'float', inputs: {in: link('p', 'vector3'), index: {value: 1}}},
            {id: 'd', category: 'subtract', type: 'float', inputs: {in1: link('y'), in2: link('x')}},
            {id: 'g', category: 'multiply', type: 'vector3', inputs: {in1: link('n', 'vector3'), in2: link('d')}},
            {id: 'a', category: 'multiply', type: 'vector3', inputs: {in1: link('g', 'vector3'), in2: {type: 'float', value: .25}}},
            {id: 'b', category: 'multiply', type: 'vector3', inputs: {in1: link('a', 'vector3'), in2: {type: 'float', value: .125}}}
        ], 'normal', 'b');
        expect(rows.filter(r => r[0] === GraphOp.Extract)).toHaveLength(2);
        expect(rows.filter(r => r[0] === GraphOp.Binary).map(r => r[1])).toEqual([SLOPE, SCALE_CHAIN]);
    });

    it('does not conflate positive and negative zero or remove a floating point add', () => {
        const rows = compile([
            {id: 'uv', category: 'texcoord', type: 'vector2'},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: {type: 'vector2', connection: {node: 'uv'}}}},
            {id: 'a', category: 'add', type: 'float', inputs: {in1: link('x'), in2: {value: 0}}},
            {id: 'b', category: 'add', type: 'float', inputs: {in1: link('x'), in2: {value: -0}}},
            {id: 'c', category: 'subtract', type: 'float', inputs: {in1: link('a'), in2: link('b')}}
        ], 'baseWeight', 'c');
        expect(rows.filter(r => r[0] === GraphOp.Binary).map(r => r[1])).toEqual([0, 0, 1]);
    });
});
