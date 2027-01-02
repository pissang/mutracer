import {graphState} from '../helpers/graphCompiler.js';
import {graphTierKey} from '../../src/renderer/materialGraph/programs.js';
import {largeSurfaceGraph} from '../fixtures/largeSurfaceGraph.js';
import {afterEach, describe, expect, it, vi} from 'vitest';
import MaterialGraph from '../../src/scene/MaterialGraph.js';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial.js';
import {graphShaderKey} from '../../src/renderer/materialGraph/plan.js';
import {EXTENDED_REGISTERS, MAX_REGISTERS, DENSE_WIDTH_SHIFT, DEST_SHIFT} from '../../src/renderer/materialGraph/bytecode.js';
import {decodeOperand, GRAPH_INSTRUCTION_FLOATS, GRAPH_INTERPRETER_REGISTERS, OperandKind} from '../../src/renderer/materialGraph/interpreter.js';
import {MATERIAL_FLOAT_COUNT, materialLayoutFields} from '../../src/renderer/materialLayoutSchema.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('browser interpreter bytecode installation', () => {
    for (const windows of [false, true]) it(`preserves logical programs across natural/universal switches (Windows=${windows})`, () => {
        vi.stubGlobal('navigator', {userAgent: windows ? 'Windows' : 'Macintosh'});
        const state = graphState();
        const graph = new MaterialGraph({nodes: [
            {id: 'uvNoise', category: 'noise2d', type: 'color3'},
            {id: 'positionNoise', category: 'noise3d', type: 'float'},
            {id: 'frame', category: 'normalmap', type: 'vector3'}
        ], terminal: {baseColor: {node: 'uvNoise'}, specularRoughness: {node: 'positionNoise'}, normal: {node: 'frame'}}});
        state.request([new OpenPBRMaterial({graph})]);
        const natural = graphShaderKey(state.requested), editing = state.editingPlan(() => true)!;
        expect(editing).toBeDefined();
        expect(graphShaderKey(editing)).not.toBe(natural);
        // Even an equal family/terminal union must distinguish the two encodings.
        const sameUnion = graphTierKey([], editing.shape!.interpreter, editing.shape!.salt!);
        expect(graphShaderKey(editing)).not.toBe(sameUnion);
        const programs = [...editing.programs!.values()];
        const logical = programs.flatMap(p => [p.surface, p.opacity, p.emission].flatMap(e => e.instructions));
        const saved = logical.slice(), field = (name: string) => materialLayoutFields().find(f => f.name === name)!.offset / 4;
        const base = new Float32Array(MATERIAL_FLOAT_COUNT);
        expect(state.installShader(natural)).toBe(true);
        const before = state.pack(base, []);
        expect(state.installShader(graphShaderKey(editing))).toBe(true);
        const packed = state.pack(base, []), header = -packed[field('_padding1')];
        expect(header).toBeGreaterThan(0);

        const geometry = new Set<number>();
        for (let at = 0; at < logical.length; at += GRAPH_INSTRUCTION_FLOATS) {
            const pc = at / GRAPH_INSTRUCTION_FLOATS, lane = pc % 2;
            const record = (header + 1 + Math.floor(pc / 2)) * MATERIAL_FLOAT_COUNT;
            const bits = packed[record + lane * 4];
            const decoded = [bits & 31, bits >> 5 & 63, bits >> 11 & 31, bits >> 16];
            decoded.push(...packed.slice(record + lane * 4 + 1, record + lane * 4 + 4));
            decoded.push(...packed.slice(record + 8 + lane * 8, record + 16 + lane * 8), -1);
            for (let k = 0; k < GRAPH_INSTRUCTION_FLOATS; k++) {
                const code = logical[at + k], actual = decoded[k];
                if (k >= 4 && code >= 0 && decodeOperand(code).kind === OperandKind.Geometry) {
                    const source = decodeOperand(code), target = decodeOperand(actual); geometry.add(source.index);
                    expect(target).toEqual({...source, kind: windows ? OperandKind.Register : OperandKind.Geometry,
                        index: source.index + (windows ? EXTENDED_REGISTERS : 0)});
                } else expect(actual).toBe(code);
            }
        }
        expect([...geometry].sort()).toEqual([0, 1, 2, 3, 4]);
        expect(state.installShader(natural)).toBe(true);
        expect(state.pack(base, [])).toEqual(before);
        expect(state.installShader(graphShaderKey(editing))).toBe(true);
        expect(state.pack(base, [])).toEqual(packed);
        expect(programs.flatMap(p => [p.surface, p.opacity, p.emission].flatMap(e => e.instructions))).toEqual(saved);
    });
});

describe('large surface graphs', () => {
    const chain = (count: number, scale = 1, length?: number) => new OpenPBRMaterial({graph: largeSurfaceGraph(count, scale, length)});

    it('reuses a warmed empty-scene shader for extended programs and rejects overflow', () => {
        const state = graphState('metal');
        state.request([]);
        const key = graphShaderKey(state.editingPlan()!);
        state.request([chain(19)]);
        expect(graphShaderKey(state.editingPlan()!)).toBe(key);
        const base = new Float32Array(MATERIAL_FLOAT_COUNT);
        expect(state.installShader(graphShaderKey(state.requested))).toBe(true);
        const reference = state.pack(base, []);
        expect(state.installShader(key)).toBe(true);
        const editing = state.pack(base, []);
        const header = -editing[materialLayoutFields().find(f => f.name === '_padding1')!.offset / 4];
        expect(editing.length).toBeLessThan(reference.length);
        expect(editing.slice(header * MATERIAL_FLOAT_COUNT, header * MATERIAL_FLOAT_COUNT + 8))
            .toEqual(reference.slice(header * MATERIAL_FLOAT_COUNT, header * MATERIAL_FLOAT_COUNT + 8));
        expect(editing.slice((header + 1) * MATERIAL_FLOAT_COUNT))
            .toEqual(reference.slice((header + 1) * MATERIAL_FLOAT_COUNT, editing.length));
        expect(state.installShader(graphShaderKey(state.requested))).toBe(true);
        expect(state.pack(base, [])).toEqual(reference);
        state.request([chain(34)]);
        expect(state.editingPlan(() => true)).toBeUndefined();
    });

    it('keeps a wide ALU chain specialized until the scene justifies the wider interpreter', () => {
        const state = graphState();
        const graph = chain(33);
        const denseStart = (materials: OpenPBRMaterial[], changesShader: boolean) => {
            state.request(materials);
            expect(state.installShader(graphShaderKey(state.requested))).toBe(changesShader);
            const buffer = state.pack(new Float32Array(materials.length * MATERIAL_FLOAT_COUNT), []);
            const header = -buffer[materialLayoutFields().find(f => f.name === '_padding1')!.offset / 4];
            return buffer[header * MATERIAL_FLOAT_COUNT + 8];
        };
        expect(denseStart([graph], true)).toBe(0);
        expect(denseStart([graph, chain(33, 2)], false)).toBe(0);
        expect(denseStart([graph, chain(3)], true)).toBeGreaterThan(0);
    });

    it.each([19, 33, MAX_REGISTERS - 1])('retains high register bits and parameter edits at width %i', width => {
        const state = graphState();
        state.request([chain(width, 1, 720)]);
        const key = graphShaderKey(state.requested);
        const [program] = state.requested.programs!.values();
        expect(program.registers).toBeGreaterThan(GRAPH_INTERPRETER_REGISTERS);
        expect(state.installShader(key)).toBe(true);
        const base = new Float32Array(MATERIAL_FLOAT_COUNT);
        const buffer = state.pack(base, []);
        const header = -buffer[materialLayoutFields().find(f => f.name === '_padding1')!.offset / 4];
        const code = program.surface.instructions;
        expect(buffer[header * MATERIAL_FLOAT_COUNT]).toBe(code.length / GRAPH_INSTRUCTION_FLOATS);
        const capacity = width < EXTENDED_REGISTERS ? EXTENDED_REGISTERS : MAX_REGISTERS;
        const dense = buffer[header * MATERIAL_FLOAT_COUNT + 8];
        expect(dense).toBeGreaterThan(0);
        for (let pc = 0; pc < code.length / GRAPH_INSTRUCTION_FLOATS; pc++) {
            const offset = (header + 1 + Math.floor(pc / 2)) * MATERIAL_FLOAT_COUNT + (pc % 2) * 4;
            const bits = buffer[offset];
            const [, , dst, type] = code.slice(pc * GRAPH_INSTRUCTION_FLOATS, pc * GRAPH_INSTRUCTION_FLOATS + 4);
            expect(bits >> DEST_SHIFT & (capacity - 1)).toBe(dst);
            expect(bits >> (DEST_SHIFT + Math.log2(capacity))).toBe(type);
            // This fixture only emits single-row instructions.
            const packed = buffer[(dense + pc) * 4];
            expect(packed >> DEST_SHIFT & (MAX_REGISTERS - 1)).toBe(dst);
            expect(packed >> DENSE_WIDTH_SHIFT & 7).toBe(type & 15);
        }
        state.request([chain(width, 2, 720)]);
        expect(graphShaderKey(state.requested)).toBe(key);
        expect(state.pack(base, [])).not.toEqual(buffer);
        state.request([chain(MAX_REGISTERS)]);
        expect(graphShaderKey(state.requested)).not.toBe(key);
        expect(state.requested.shape?.specialized).toHaveLength(1);
    });
});
