import {describe, expect, it, vi} from 'vitest';
import {makeShaderDataDefinitions} from 'webgpu-utils';
import MaterialGraph, {type MaterialGraphNode} from '../../src/scene/MaterialGraph.js';
import {normalizeGraph} from '../../src/renderer/materialGraph/normalize.js';
import {flattenGraph} from '../../src/renderer/materialGraph/flatten.js';
import {generateGraphIR} from '../../src/renderer/materialGraph/generate.js';
import {sceneGraphProgram} from '../../src/renderer/materialGraph/fixed.js';
import {buildGraphProgram, graphOperationSwitch, operationFilter, GRAPH_INSTRUCTION_FLOATS, GraphOp} from '../../src/renderer/materialGraph/interpreter.js';
import {optimizeEntry} from '../../src/renderer/materialGraph/optimize.js';
import {fixedGraphPlan, packGraphBuffer} from '../../src/renderer/materialGraph/programs.js';
import {materialGraphShaderIR} from '../../src/renderer/materialGraph/specialize.js';
import {deferredTrace} from '../../src/renderer/materialGraph/deferred.js';
import {
    shouldInterpretDeferredGraphs,
} from '../../src/renderer/materialGraph/denseGraph.js';
import {
    DEFAULT_REGISTERS,
    DENSE_EXTRA_SHIFT,
    DENSE_NEEDS_FRAME,
    DENSE_NEEDS_NORMAL,
    DENSE_NEEDS_UV,
    EXTENDED_REGISTERS,
    graphRegisterBudget,
    MUL_ADD,
    OP_BITS,
} from '../../src/renderer/materialGraph/bytecode.js';
import {MATERIAL_FLOAT_COUNT, MATERIAL_ROW_COUNT, materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';
import {foldGraphNodes} from '../../src/renderer/materialGraph/fold.js';
import {graphPorts, GraphSource} from '../../src/renderer/materialGraph/ir.js';

const link = (node: string, type: 'float' | 'vector2' | 'vector3' | 'color3' = 'float') => ({connection: {node}, type});
const pad1 = materialLayoutFields().find(f => f.name === '_padding1')!.offset / 4;

function buildIR(nodes: MaterialGraphNode[], terminal: Record<string, {node: string}>) {
    const norm = normalizeGraph(new MaterialGraph({nodes, terminal}));
    expect(norm.diagnostics).toEqual([]);
    return {norm, ir: flattenGraph(norm)};
}

function makeNoiseChain(count: number) {
    const nodes: MaterialGraphNode[] = [
        {id: 'p', category: 'position', type: 'vector3'},
    ];
    let prev = 'p';
    for (let i = 0; i < count; i++) {
        nodes.push({
            id: `n${i}`, category: 'fractal3d', type: 'float',
            inputs: {position: link('p', 'vector3'), octaves: {type: 'integer', value: 3}, amplitude: {value: 0.5 + i * 0.01}},
        });
        if (i === 0) {
            prev = 'n0';
        } else {
            nodes.push({
                id: `a${i}`, category: 'add', type: 'float',
                inputs: {in1: link(prev), in2: link(`n${i}`)},
            });
            prev = `a${i}`;
        }
    }
    return buildIR(nodes, {specularRoughness: {node: prev}});
}

describe('dense graphPass interpreter and complexity routing', () => {
    it('routes simple graphs to specialized evaluators and complex graphs to dense interpreter', () => {
        const small = makeNoiseChain(2);
        const big = makeNoiseChain(28);

        const smallPlan = fixedGraphPlan([{key: 'small', program: sceneGraphProgram(small.ir).program}], e => e);
        const bigPlan = fixedGraphPlan([{key: 'big', program: sceneGraphProgram(big.ir).program}], e => e);
        expect(shouldInterpretDeferredGraphs(smallPlan.interpreter!.fixedPrograms, 'auto')).toBe(false);
        expect(shouldInterpretDeferredGraphs(bigPlan.interpreter!.fixedPrograms, 'auto')).toBe(true);
        expect(shouldInterpretDeferredGraphs(smallPlan.interpreter!.fixedPrograms, 'interpret')).toBe(true);
        expect(shouldInterpretDeferredGraphs(bigPlan.interpreter!.fixedPrograms, 'specialize')).toBe(false);
    });

    it('fuses multiply-add and single-use fractal offset without duplicating shared fractal nodes', () => {
        const {ir: singleIr} = buildIR([
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'f', category: 'fractal3d', type: 'float', inputs: {position: link('p', 'vector3'), amplitude: {value: 0.4}}},
            {id: 'off', category: 'add', type: 'float', inputs: {in1: link('f'), in2: {value: 0.25}}},
            {id: 'm', category: 'multiply', type: 'float', inputs: {in1: link('off'), in2: {value: 0.8}}},
            {id: 'a', category: 'add', type: 'float', inputs: {in1: link('m'), in2: {value: 0.1}}},
        ], {specularRoughness: {node: 'a'}});
        const {program} = buildGraphProgram(singleIr);
        const {parameters} = generateGraphIR(singleIr);
        const slots: number[][] = [];
        for (let i = 0; i < parameters.length; i += 4) slots.push(parameters.slice(i, i + 4));
        const opt = optimizeEntry(program!.surface.instructions, slots, [0], graphRegisterBudget(program!.registers));
        const rows: number[][] = [];
        for (let i = 0; i < opt.length; i += GRAPH_INSTRUCTION_FLOATS) rows.push(opt.slice(i, i + GRAPH_INSTRUCTION_FLOATS));
        // Fractal absorbed `off` into its pivot slot (a[6] >= 0), and `m + 0.1` became MUL_ADD.
        const noiseRows = rows.filter(r => r[0] === GraphOp.Noise);
        expect(noiseRows).toHaveLength(1);
        expect(noiseRows[0][6]).toBeGreaterThanOrEqual(0);
        expect(rows.filter(r => r[0] === GraphOp.Binary).map(r => r[1])).toEqual([MUL_ADD]);

        // Shared fractal used by two distinct additions must NOT be duplicated.
        const {ir: sharedIr} = buildIR([
            {id: 'p', category: 'position', type: 'vector3'},
            {id: 'f', category: 'fractal3d', type: 'float', inputs: {position: link('p', 'vector3'), amplitude: {value: 0.4}}},
            {id: 'a1', category: 'add', type: 'float', inputs: {in1: link('f'), in2: {value: 0.2}}},
            {id: 'a2', category: 'add', type: 'float', inputs: {in1: link('f'), in2: {value: 0.5}}},
        ], {specularRoughness: {node: 'a1'}, baseWeight: {node: 'a2'}});
        const sharedProg = buildGraphProgram(sharedIr).program!;
        const sharedParams = generateGraphIR(sharedIr).parameters;
        const sharedSlots: number[][] = [];
        for (let i = 0; i < sharedParams.length; i += 4) sharedSlots.push(sharedParams.slice(i, i + 4));
        const sharedOpt = optimizeEntry(sharedProg.surface.instructions, sharedSlots, [0], graphRegisterBudget(sharedProg.registers));
        const sharedRows: number[][] = [];
        for (let i = 0; i < sharedOpt.length; i += GRAPH_INSTRUCTION_FLOATS) sharedRows.push(sharedOpt.slice(i, i + GRAPH_INSTRUCTION_FLOATS));
        expect(sharedRows.filter(r => r[0] === GraphOp.Noise)).toHaveLength(1);
        expect(sharedRows.find(r => r[0] === GraphOp.Noise)![6]).toBe(-1);
    });

    it('computes shared register budgets within legacy and extended caps', () => {
        expect(graphRegisterBudget(0)).toBe(3);
        expect(graphRegisterBudget(12)).toBe(14);
        expect(graphRegisterBudget(16)).toBe(DEFAULT_REGISTERS);
        expect(graphRegisterBudget(20)).toBe(22);
        expect(graphRegisterBudget(32)).toBe(EXTENDED_REGISTERS);
    });

    it('packs dense tail metadata without clobbering legacy program headers', () => {
        const {norm, ir} = buildIR([
            {id: 'uv', category: 'texcoord', type: 'vector2'},
            {id: 'n', category: 'normal', type: 'vector3'},
            {id: 'x', category: 'extract', type: 'float', inputs: {in: link('uv', 'vector2'), index: {value: 0}}},
            {id: 'm', category: 'multiply', type: 'float', inputs: {in1: link('x'), in2: {value: 0.5}}},
            {id: 'a', category: 'add', type: 'float', inputs: {in1: link('m'), in2: {value: 0.25}}},
        ], {specularRoughness: {node: 'a'}, normal: {node: 'n'}});
        const program = sceneGraphProgram(ir).program!;
        const baseBuf = new Float32Array(MATERIAL_FLOAT_COUNT);
        const chunks: number[][] = [[0, 0, 0], [0]];
        for (let j = 0; j < ir.parameters.length; j += 4) chunks.push(ir.parameters.slice(j, j + 4));
        for (const v of foldGraphNodes(ir)) if (v.length) chunks.push(v);
        baseBuf[pad1 + 1] = 1;
        const simple = packGraphBuffer(baseBuf, chunks.slice(), new Map([[norm.key, program]]), [[0, norm.key, 0]], pad1);
        expect(simple[MATERIAL_FLOAT_COUNT + 4]).toBe(0);
        expect(simple[-simple[pad1] * MATERIAL_FLOAT_COUNT + 8]).toBe(0);
        const heavy = makeNoiseChain(28);
        const packed = packGraphBuffer(baseBuf, chunks, new Map([
            [norm.key, program], [heavy.norm.key, sceneGraphProgram(heavy.ir).program!],
        ]), [[0, norm.key, 0]], pad1);
        expect(packed.length % MATERIAL_FLOAT_COUNT).toBe(0);

        const headerRecord = -packed[pad1];
        expect(headerRecord).toBeGreaterThan(1);
        // Legacy header row 0..1 intact: surfaceCount > 0, programIndex == 1
        expect(packed[headerRecord * MATERIAL_FLOAT_COUNT]).toBeGreaterThan(0);
        expect(packed[headerRecord * MATERIAL_FLOAT_COUNT + 6]).toBe(1);
        // Dense metadata in header row 2
        const progBase = packed[headerRecord * MATERIAL_FLOAT_COUNT + 8];
        const surfVec4 = packed[headerRecord * MATERIAL_FLOAT_COUNT + 9];
        const totalVec4 = packed[headerRecord * MATERIAL_FLOAT_COUNT + 10];
        const needsMask = packed[headerRecord * MATERIAL_FLOAT_COUNT + 11];
        expect(progBase).toBeGreaterThan(headerRecord * MATERIAL_ROW_COUNT);
        expect(surfVec4).toBeGreaterThan(0);
        expect(totalVec4).toBe(surfVec4);
        expect(needsMask & (DENSE_NEEDS_UV | DENSE_NEEDS_NORMAL)).toBe(DENSE_NEEDS_UV | DENSE_NEEDS_NORMAL);
        expect(needsMask & DENSE_NEEDS_FRAME).toBe(0);
        // Dense param base stored in emission slot 0 row 1
        const paramBase = packed[1 * MATERIAL_FLOAT_COUNT + 4];
        expect(paramBase).toBeGreaterThan(headerRecord * MATERIAL_ROW_COUNT);
        // Every dense instruction walks cleanly to progBase + totalVec4
        let pc = progBase;
        let seenMulAdd = false;
        while (pc < progBase + totalVec4) {
            const header = packed[pc * 4];
            const op = header & ((1 << OP_BITS) - 1);
            const sub = (header >> OP_BITS) & 63;
            const extra = (header >> DENSE_EXTRA_SHIFT) & 3;
            if (op === GraphOp.Binary && sub === MUL_ADD) seenMulAdd = true;
            pc += 1 + (op === GraphOp.Store ? 0 : extra);
        }
        expect(pc).toBe(progBase + totalVec4);
        expect(seenMulAdd).toBe(true);
    });

    it.each([
        [GraphOp.Combine, 0, 2],
        [GraphOp.Combine, 1, 2],
        [GraphOp.Combine, 2, 3],
        [GraphOp.Noise, 0, 2],
        [GraphOp.Noise, 1, 2],
        [GraphOp.Noise, 2, 5],
    ])('limits operand reads for op %i, variant %i to slot %i', (op, sub, last) => {
        const reads = new Set<number>();
        graphOperationSwitch({
            uses: operationFilter(new Map([[op, new Set([sub])]])),
            operand: k => { reads.add(k); return 'v'; },
            ctx: 'ctx', code0: 'code0', hasFactor: 'hasFactor', salt: 0,
        });
        expect(Math.max(...reads)).toBe(last);
    });

    it('matches deferredTrace queue layouts for compact and full hits', () => {
        vi.stubGlobal('GPUShaderStage', {COMPUTE: 4});
        try {
            const big = makeNoiseChain(28);
            const plan = fixedGraphPlan([{key: 'big', program: sceneGraphProgram(big.ir).program}], e => e);
            for (const compactHit of [false, true]) {
                for (const frames of [false, true]) {
                    const queueOpts = {
                        volume: true, lightTree: true, coatFrames: frames, compactHit,
                        ...(compactHit ? {compactVertex: {compactVertices: true, constants: {USE_UV: true, USE_TANGENT: true}}} : {}),
                    };
                    const hooks = materialGraphShaderIR([], frames, plan.interpreter, true, true, [], queueOpts);
                    expect(hooks.deferred).toBeDefined();
                    const wgsl = hooks.deferred!;
                    // Verify GraphBlock layout matches deferredTrace byte-for-byte.
                    const traceDefs = makeShaderDataDefinitions(deferredTrace({
                        ...queueOpts, frames, guides: 'volume', fields: ['baseColor', 'specularRoughness'],
                    }, frames));
                    const evalDefs = makeShaderDataDefinitions(wgsl);
                    expect(evalDefs.structs.GraphBlock.size).toBe(traceDefs.structs.GraphBlock.size);
                    expect(evalDefs.structs.GraphQueue.fields.blocks.offset).toBe(traceDefs.structs.GraphQueue.fields.blocks.offset);
                }
            }

            // Also verify non-directOperands + mixed specialized fallback (programOffset > 0) produces valid WGSL structures.
            const nonDirect = buildIR([
                {id: 'p', category: 'position', type: 'vector3'},
                {id: 's', category: 'multiply', type: 'vector3', inputs: {in1: link('p', 'vector3'), in2: {type: 'float', value: 0.25}}},
                {id: 'a', category: 'add', type: 'vector3', inputs: {in1: link('s', 'vector3'), in2: {value: [0.25, 0, 0]}}},
            ], {normal: {node: 'a'}}).ir;
            const in2Slots: number[] = [];
            for (let i = 0; i < nonDirect.inputs.length; i += 5)
                if (nonDirect.inputs[i] === graphPorts.indexOf('in2') && nonDirect.inputs[i + 2] === GraphSource.Parameter) in2Slots.push(i + 3);
            nonDirect.inputs[in2Slots[1]] = nonDirect.inputs[in2Slots[0]];
            const ndProg = sceneGraphProgram(nonDirect).program!;
            expect(ndProg.directOperands).toBe(false);
            const ndPlan = fixedGraphPlan([{key: 'nd', program: ndProg}], e => e);
            const mixedHooks = materialGraphShaderIR([big.ir], true, {...ndPlan.interpreter!, deferredMode: 'interpret'}, true, true, [], {volume: false, coatFrames: true, compactHit: true});
            expect(makeShaderDataDefinitions(mixedHooks.deferred!).structs.GraphBlock.size).toBeGreaterThan(0);
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
