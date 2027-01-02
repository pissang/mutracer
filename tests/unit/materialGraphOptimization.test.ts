import {describe, expect, it} from 'vitest';
import MaterialGraph, {type MaterialGraphNode} from '../../src/scene/MaterialGraph.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {generateGraphIR} from '../../src/renderer/materialGraph/generate.js';
import {buildGraphProgram, GraphOp, GRAPH_INSTRUCTION_FLOATS} from '../../src/renderer/materialGraph/interpreter.js';
import {appendGraphPrograms} from '../../src/renderer/materialGraph/programs.js';
import {graphPorts, GraphSource} from '../../src/renderer/materialGraph/ir.js';
import {optimizeEntry} from '../../src/renderer/materialGraph/optimize.js';
import {RAMP_SHARED, RAMP_EASE, RAMP_LINEAR, SCALE_CHAIN, SLOPE} from '../../src/renderer/materialGraph/bytecode.js';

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
    it('packs scalar parameters per instance without mutating authored values', () => {
        const ir = flattenGraph(normalizeGraph(new MaterialGraph({nodes: [
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 's', category: 'multiply', type: 'vector3', inputs: {in1: link('p', 'vector3'), in2: {type: 'float', value: .25}}},
            {id: 'c', category: 'constant', type: 'float', inputs: {value: {value: .75}}}
        ], terminal: {normal: {node: 's'}, baseWeight: {node: 'c'}}})));
        const {program} = buildGraphProgram(ir);
        expect(program?.directOperands).toBe(true);
        const {parameters} = generateGraphIR(ir);
        const slots: number[][] = [[], []];
        for (let i = 0; i < parameters.length; i += 4) slots.push(parameters.slice(i, i + 4));
        const index = slots.findIndex(v => v[0] === .25);
        const edited = slots.slice();
        edited[index] = [-0];
        const chunks = slots.concat(edited);
        appendGraphPrograms(chunks, 0, new Map([['shared', program!]]), [[0, 'shared', 0], [1, 'shared', slots.length]]);
        expect(chunks[index]).toEqual([.25, .25, .25, .25]);
        expect(chunks[index + slots.length]).toEqual([-0, -0, -0, -0]);
        expect(chunks[slots.length - 1]).toEqual([.75, .75, .75, .75]);
        expect(slots[index]).toEqual([.25, 0, 0, 0]);
        expect(edited[index]).toEqual([-0]);
    });

    it('keeps decoding at each read when a parameter slot has two widths', () => {
        const ir = flattenGraph(normalizeGraph(new MaterialGraph({nodes: [
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 's', category: 'multiply', type: 'vector3', inputs: {in1: link('p', 'vector3'), in2: {type: 'float', value: .25}}},
            {id: 'a', category: 'add', type: 'vector3', inputs: {in1: link('s', 'vector3'), in2: {value: [.25, 0, 0]}}}
        ], terminal: {normal: {node: 'a'}}})));
        expect(buildGraphProgram(ir).program?.directOperands).toBe(true);
        const inputs = [];
        for (let i = 0; i < ir.inputs.length; i += 5)
            if (ir.inputs[i] === graphPorts.indexOf('in2') && ir.inputs[i + 2] === GraphSource.Parameter) inputs.push(i + 3);
        expect(inputs).toHaveLength(2);
        ir.inputs[inputs[1]] = ir.inputs[inputs[0]];
        expect(buildGraphProgram(ir).program?.directOperands).toBe(false);
    });

    for (const [curve, high, variant] of [
        ['clamp', 1, RAMP_SHARED], ['clamp', .8, RAMP_LINEAR], ['smoothstep', 1, RAMP_EASE]
    ] as const) it('retains the ramp controls for ' + curve + ' up to ' + high, () => {
        const rows = compile([
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'c', category: 'convert', type: 'color3', inputs: {in: link('p', 'vector3')}},
            {id: 'l', category: 'luminance', type: 'color3', inputs: {in: link('c', 'color3')}},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: link('l', 'color3'), index: {value: 2}}},
            {id: 'r', category: 'remap', type: 'float', inputs: {in: link('x'), inlow: {value: .2}, inhigh: {value: .7}}},
            {id: 't', category: curve, type: 'float', inputs: {in: link('r'), high: {value: high}}},
            {id: 'm', category: 'mix', type: 'color3', inputs: {mix: link('t'), bg: {value: [.3, .4, .5]}, fg: {value: [1, .6, .1]}}}
        ], 'baseColor', 'm');
        expect(rows.map(r => r[0])).toEqual([GraphOp.Geometry, GraphOp.Luminance, GraphOp.Remap, GraphOp.Store]);
        expect(rows[1][3] & 15).toBe(1);
        expect(rows[2][1]).toBe(variant);
        expect(rows[2].slice(4).filter(x => x >= 0)).toHaveLength(variant === RAMP_SHARED ? 7 : 9);
    });

    it('restores separate ramp limits when any instance edits one boundary', () => {
        const graph = new MaterialGraph({nodes: [
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: link('p', 'vector3')}},
            {id: 'r', category: 'remap', type: 'float', inputs: {in: link('x'), outlow: {value: .2}}},
            {id: 't', category: 'clamp', type: 'float', inputs: {in: link('r'), low: {value: .2}}},
            {id: 'm', category: 'mix', type: 'float', inputs: {mix: link('t'), bg: {value: .1}, fg: {value: .8}}}
        ], terminal: {baseWeight: {node: 'm'}}});
        const ir = () => flattenGraph(normalizeGraph(graph));
        const {program} = buildGraphProgram(ir());
        const first = generateGraphIR(ir()).parameters;
        const variant = (low: number) => {
            graph.setInput('t', 'low', {type: 'float', value: low});
            const values = first.concat(generateGraphIR(ir()).parameters), slots = [];
            for (let i = 0; i < values.length; i += 4) slots.push(values.slice(i, i + 4));
            const code = optimizeEntry(program!.surface.instructions, slots, [0, first.length / 4], program!.registers);
            for (let i = 0; i < code.length; i += GRAPH_INSTRUCTION_FLOATS) if (code[i] === GraphOp.Remap) return code[i + 1];
        };
        expect(variant(.2)).toBe(RAMP_SHARED);
        expect(variant(.25)).toBe(RAMP_LINEAR);
        expect(variant(.2)).toBe(RAMP_SHARED);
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
