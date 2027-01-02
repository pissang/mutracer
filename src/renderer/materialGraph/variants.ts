import {sceneGraphProgram} from './fixed.js';
import {flattenGraphUnchecked} from './flatten.js';
import type {GraphProgramResult} from './interpreter.js';
import type {NormalizedGraph} from './normalize.js';
import {fixedGraphPlan, graphInterpreterBytes, graphTierKey} from './programs.js';
import type {GraphPlan, GraphShape, PlanBase} from './plan.js';
import {graphCompilerBackend} from '../shaderCompilePolicy.js';

export class GraphVariants {
    constructor(readonly salt = 0) {}
    private programCache = new Map<string, GraphProgramResult>();

    scene(base: PlanBase, available: boolean): GraphPlan {
        const {key, structures} = base;
        if (!available || !structures.length) return {...base, shape: this.shape(structures)};
        const {programs, specialized, interpreter} = fixedGraphPlan(structures, g => ({key: g.key, program: this.program(g)}));
        // A closed set can be inlined or queued. Neither uses the open decoder's cost model.
        return {...base, programs, shape: {shaderKey: `fixed:${this.salt}:${key}`, specialized, interpreter,
            salt: this.salt, fixed: true, interpreterBytes: 0}};
    }
    shape(specialized: NormalizedGraph[], interpreter?: GraphShape['interpreter']): GraphShape {
        return {salt: this.salt, shaderKey: graphTierKey(specialized, interpreter, this.salt), specialized, interpreter,
            interpreterBytes: interpreter ? graphInterpreterBytes(interpreter, graphCompilerBackend() === 'd3d12') : 0};
    }
    private program(graph: NormalizedGraph) {
        let result = this.programCache.get(graph.key);
        if (!result) this.programCache.set(graph.key, result = sceneGraphProgram(flattenGraphUnchecked(graph)));
        return result.program;
    }
}
