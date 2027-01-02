import {GraphCompileCalibration} from '../../src/renderer/shaderCompilePolicy.js';
import {describe, expect, it} from 'vitest';
import MaterialGraph from '../../src/scene/MaterialGraph.js';
import OpenPBRMaterial from '../../src/scene/OpenPBRMaterial.js';
import {MaterialGraphState, graphShaderKey} from '../../src/renderer/materialGraph/state.js';
import {TestGraphState} from '../helpers/graphCompiler.js';
import {materialGraphShader} from '../../src/renderer/materialGraph/shader.js';
import {MATERIAL_FLOAT_COUNT} from '../../src/renderer/materialLayoutSchema.js';

function roughnessGraph(category: 'sin' | 'cos' | 'clamp', scale = 1) {
    return new MaterialGraph({nodes: [
        {id: 'uv', category: 'texcoord', type: 'vector2'},
        {id: 'x', category: 'extract', type: 'float', inputs: {in: {connection: {node: 'uv'}}, index: {type: 'integer', value: 0}}},
        {id: 'value', category, type: 'float', inputs: {in: {connection: {node: 'x'}}}},
        {id: 'scaled', category: 'multiply', type: 'float', inputs: {in1: {connection: {node: 'value'}}, in2: {value: scale}}}
    ], terminal: {specularRoughness: {node: 'scaled'}}});
}

function newState(backend: 'metal' | 'd3d12' = 'metal') {
    const state = new MaterialGraphState();
    state.interpreterAvailable = true;
    state.calibration = new GraphCompileCalibration(backend);
    return state;
}

describe('material graph shader variants', () => {
    it('switches decoders when an edit introduces implicit geometry with the same opcode families', () => {
        const explicit = new OpenPBRMaterial({graph: new MaterialGraph({nodes: [
            {id: 'uv', category: 'texcoord', type: 'vector2'},
            {id: 'n', category: 'noise2d', type: 'color3', inputs: {texcoord: {type: 'vector2', connection: {node: 'uv'}}}}
        ], terminal: {baseColor: {node: 'n'}}})});
        const implicit = new OpenPBRMaterial({graph: new MaterialGraph({
            nodes: [{id: 'n', category: 'noise2d', type: 'color3'}], terminal: {baseColor: {node: 'n'}}
        })});
        const state = newState();
        state.request([explicit]);
        const first = graphShaderKey(state.requested);
        expect(state.requested.shape?.interpreter?.directOperands).toBe(true);
        expect(state.installShader(first)).toBe(true);
        state.request([explicit, implicit]);
        expect(state.requested.shape?.interpreter?.directOperands).toBe(false);
        expect(graphShaderKey(state.requested)).not.toBe(first);
    });

    it.each(['specialized', 'interpreter'] as const)('reuses the %s shader for parameter edits', tier => {
        const materials = [new OpenPBRMaterial({graph: roughnessGraph('sin', 2)}), new OpenPBRMaterial({graph: roughnessGraph('cos', 3)})];
        const state = new TestGraphState({tier});
        state.interpreterAvailable = true;
        state.request(materials);
        const key = graphShaderKey(state.requested);
        state.installShader(key);
        const generation = state.generation, revision = state.revision;
        materials[0].graph = roughnessGraph('sin', 5);
        state.request(materials);
        // Same variant, installed synchronously; only the material buffer changes.
        expect(graphShaderKey(state.requested)).toBe(key);
        expect(graphShaderKey(state.active)).toBe(key);
        expect(state.status).toBe('ready');
        expect(state.revision).toBe(revision + 1);
        expect(state.installedRevision).toBe(state.revision);
        expect(state.generation).toBe(generation);
        const packed = state.pack(new Float32Array(2 * MATERIAL_FLOAT_COUNT), []);
        expect([...packed]).toContain(5);
    });

    it('serves any interpretable set on the universal editing interpreter without leaking it into other plans', () => {
        const state = newState();
        state.request([new OpenPBRMaterial({graph: roughnessGraph('sin')})]);
        state.installShader(graphShaderKey(state.requested));
        const natural = graphShaderKey(state.requested);
        const editing = state.editingPlan(undefined, true)!;
        expect(editing.interpreterTerminals).toEqual(expect.arrayContaining(['opacity', 'normal', 'emissionColor', 'transmissionWeight']));
        // A structural edit restarts accumulation exactly once.
        const generation = state.generation;
        state.request([new OpenPBRMaterial({graph: roughnessGraph('clamp', 2)})]);
        expect(state.installShader(graphShaderKey(editing))).toBe(true);
        expect(state.editingInstalled).toBe(true);
        expect(state.generation).toBe(generation + 1);
        // Other variants keep compiling the set's own plan, during the debounce and after
        // further edits that the universal interpreter covers.
        expect(state.candidate(true).shape?.universal).toBeFalsy();
        state.request([new OpenPBRMaterial({graph: roughnessGraph('cos', 2)})]);
        expect(state.requested.shape?.universal).toBeFalsy();
        expect(state.candidate(true).shape?.universal).toBeFalsy();
        expect(state.candidate(true, () => true).shape?.universal).toBeFalsy();
        expect(graphShaderKey(state.requested)).not.toBe(graphShaderKey(editing));
        // Switching back to the fixed shader preserves the accumulated samples.
        expect(state.installShader(graphShaderKey(editing))).toBe(true);
        const installed = state.generation;
        expect(state.installShader(graphShaderKey(state.requested))).toBe(true);
        expect(state.editingInstalled).toBe(false);
        expect(state.generation).toBe(installed);
        expect(natural).not.toBe(graphShaderKey(editing));
    });

    it('offers the universal editing interpreter only within the background compile ceiling', () => {
        const universal = (compileBackend: 'metal' | 'd3d12') => {
            const state = newState(compileBackend);
            state.request([new OpenPBRMaterial({graph: roughnessGraph('sin')})]);
            return state.editingPlan(undefined, true);
        };
        expect(universal('metal')).toBeDefined();
        // D3D12 warms its small fallback before the longer editing compile.
        expect(universal('d3d12')).toBeDefined();
        const slow = newState('d3d12');
        slow.calibration.speed = 20;
        slow.request([]);
        expect(slow.editingPlan()).toBeUndefined();
        // A pipeline already compiled remains usable after calibration changes.
        expect(slow.editingPlan(() => true)).toBeDefined();
    });

    it('charges an empty scene editing prefetch to the interpreter rather than the graph-free kernel', () => {
        const state = newState(); state.request([]);
        const plan = state.editingPlan()!, bytes = state.calibration.graphFreeBytes;
        expect(plan.key).toBe('');
        const totalBytes = bytes + plan.shape!.interpreterBytes;
        const ms = state.calibration.predictMs({totalBytes, interpreterBytes: plan.shape!.interpreterBytes});
        const sample = state.observeCompile(plan, totalBytes, ms, 0);
        expect(sample.interpreterBytes).toBe(plan.shape!.interpreterBytes);
        expect(state.calibration.graphFreeBytes).toBe(bytes);
        expect(state.calibration.speed).toBeCloseTo(1);
    });

    it('uses the first graph installation without scheduling a second interpreter', () => {
        const state = newState(), material = new OpenPBRMaterial();
        state.request([material]);
        // Only the engine's universal prefetch emits interpreter code without graphs.
        expect(state.editingPlan()?.shape?.universal).toBe(true);
        material.graph = roughnessGraph('sin');
        state.request([material]);
        state.installShader(graphShaderKey(state.requested));
        expect(materialGraphShader(state.active, true, true, [], {volume: false, coatFrames: true}).directGraph).toBe(true);
        expect(state.editingPlan()).toBeUndefined();
    });
});
