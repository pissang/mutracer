import type OpenPBRMaterial from '../../scene/OpenPBRMaterial.js';
import type {GraphProgram} from './interpreter.js';
import type {NormalizedGraph} from './normalize.js';
import type {InterpreterConfig} from './programs.js';

/** Shader identity and code generation settings, independent of material values. */
export interface GraphShape {
    shaderKey: string;
    specialized: NormalizedGraph[];
    interpreter?: InterpreterConfig;
    interpreterBytes: number;
    salt?: number;
    fixed?: boolean;
    universal?: boolean;
}

export interface PlanBase {
    key: string;
    materials?: readonly OpenPBRMaterial[];
    graphs: (NormalizedGraph | undefined)[];
    structures: NormalizedGraph[];
    slots?: ReadonlyMap<OpenPBRMaterial, OpenPBRMaterial>;
}

export interface GraphPlan extends PlanBase {
    shape?: GraphShape;
    programs?: ReadonlyMap<string, GraphProgram>;
}

export const emptyGraphPlan = (): GraphPlan => ({key: '', graphs: [], structures: []});
export const graphShaderKey = (plan: GraphPlan) => plan.shape?.shaderKey ?? plan.key;

/** Track authored edits even when the compiler is still loading. */
export class GraphSources {
    private previous: {graph: OpenPBRMaterial['graph']; revision?: number}[] = [];
    get hasGraphs() { return this.previous.length > 0; }

    update(materials: readonly OpenPBRMaterial[]) {
        const previous = this.previous;
        if (!materials.some(m => m.graph)) {
            this.previous = [];
            return previous.length > 0;
        }
        this.previous = materials.map(({graph}) => ({graph, revision: graph?.revision}));
        return previous.length !== materials.length || this.previous.some(({graph, revision}, i) =>
            graph !== previous[i].graph || revision !== previous[i].revision);
    }
}
