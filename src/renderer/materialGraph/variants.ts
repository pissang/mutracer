import {sceneGraphProgram} from './fixed.js';
import {flattenGraphUnchecked} from './flatten.js';
import type {GraphProgram, GraphProgramResult} from './interpreter.js';
import type {NormalizedGraph} from './normalize.js';
import {fixedGraphPlan, graphInterpreterBytes, graphTierKey} from './programs.js';
import type {GraphPlan, GraphShape, PlanBase} from './state.js';
import {graphCompilerBackend} from '../shaderCompilePolicy.js';

export class GraphVariants {
    constructor(readonly salt = 0) {}
    private programCache = new Map<string, GraphProgramResult>();

    scene({key, structures}: PlanBase, available: boolean): GraphShape {
        if (!available || !structures.length) return this.shape(structures);
        const {programs, specialized, interpreter} = fixedGraphPlan(structures, g => ({key: g.key, program: this.program(g)}));
        // A closed set can be inlined or queued. Neither uses the open decoder's cost model.
        return {shaderKey: `fixed:${this.salt}:${key}`, specialized, interpreter,
            fixed: programs, interpreterBytes: 0};
    }
    shape(specialized: NormalizedGraph[], interpreter?: GraphShape['interpreter']): GraphShape {
        return {shaderKey: graphTierKey(specialized, interpreter, this.salt), specialized, interpreter,
            interpreterBytes: interpreter ? graphInterpreterBytes(interpreter, graphCompilerBackend() === 'd3d12') : 0};
    }
    plan(base: PlanBase, shape: GraphShape): GraphPlan {
        const programs = shape.fixed ?? new Map<string, GraphProgram>();
        if (!shape.fixed && shape.interpreter) {
            const specialized = new Set(shape.specialized.map(g => g.key));
            for (const g of base.structures) {
                if (specialized.has(g.key)) continue;
                const program = this.program(g);
                if (program) programs.set(g.key, program);
            }
        }
        return {...base, shaderKey: shape.shaderKey, specialized: shape.specialized, programs, interpreter: !!shape.interpreter,
            interpreterTerminals: shape.interpreter?.terminals ?? [], interpreterFamilies: shape.interpreter?.families, interpreterSalt: this.salt,
            interpreterEmission: shape.interpreter?.emission, interpreterOpacity: shape.interpreter?.opacity,
            shape};
    }
    program(graph: NormalizedGraph) {
        let result = this.programCache.get(graph.key);
        if (!result) this.programCache.set(graph.key, result = sceneGraphProgram(flattenGraphUnchecked(graph)));
        return result.program;
    }
}
