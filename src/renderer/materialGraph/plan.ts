import {GraphCompileCalibration, graphCompilerBackend} from '../shaderCompilePolicy.js';
import type {MaterialGraphCompilationState} from './state.js';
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
    graphs: (NormalizedGraph | undefined)[];
    structures: NormalizedGraph[];
    byMaterial?: ReadonlyMap<OpenPBRMaterial, NormalizedGraph>;
    slots?: ReadonlyMap<OpenPBRMaterial, OpenPBRMaterial>;
}

export interface GraphPlan extends PlanBase {
    shape?: GraphShape;
    programs?: ReadonlyMap<string, GraphProgram>;
}

const emptyGraphPlan = (): GraphPlan => ({key: '', graphs: [], structures: []});
export const graphShaderKey = (plan: GraphPlan) => plan.shape?.shaderKey ?? plan.key;

/** Track authored edits even when the compiler is still loading. */
export abstract class GraphStateBase {
    capabilities = 'atlas';
    /** Browser transport opts out until graph emission is available at emission points. */
    emissionSampling = true;
    active = emptyGraphPlan();
    requested = emptyGraphPlan();
    revision = 0;
    installedRevision = 0;
    generation = 0;
    compilation?: MaterialGraphCompilationState['compilation'];
    status: MaterialGraphCompilationState['status'] = 'idle';
    diagnostics: MaterialGraphCompilationState['diagnostics'] = [];
    /** WebGPU can run fixed programs and the reusable editing interpreter. */
    interpreterAvailable = false;
    /** Compile speed of this device; shared by the passes of one device. Default: a
     * calibration with this platform's prior. */
    calibration = new GraphCompileCalibration(graphCompilerBackend());
    protected compileFailed = false;
    protected materials: OpenPBRMaterial[] = [];
    get editingInstalled() { return !!this.active.shape?.universal; }

    abstract slotCapabilities(): OpenPBRMaterial[];
    capabilityMaterials(retained: readonly OpenPBRMaterial[] = []) {
        return [...this.materials, ...retained, ...this.slotCapabilities()];
    }

    /** Compile sample of the ray-tracing kernel for `plan` (calibration input). */
    observeCompile(plan: GraphPlan, totalBytes: number, ms: number, overlapMs: number) {
        // Closed graph costs depend on the selected layout. Record their duration
        // without feeding it back as a graph-free or open interpreter compile.
        const {interpreterBytes = 0, fixed} = plan.shape ?? {};
        return this.calibration.observe({totalBytes, interpreterBytes, ms, overlapMs}, !fixed);
    }
    fail(revision: number, error: unknown) {
        if (revision !== this.revision) return;
        this.status = 'failed';
        this.compileFailed = true;
        this.diagnostics = [{code: 'shader-compilation', message: error instanceof Error ? error.message : String(error)}];
    }
    get diagnosticsState(): MaterialGraphCompilationState {
        return {revision: this.revision, installedRevision: this.installedRevision, status: this.status,
            compilation: this.compilation && {...this.compilation}, diagnostics: this.diagnostics.map(d => ({...d})),
            topologyCount: this.requested.structures.length};
    }

    private previous: {graph: OpenPBRMaterial['graph']; revision?: number}[] = [];
    protected get hasGraphs() { return this.previous.length > 0; }

    protected updateSources(materials: OpenPBRMaterial[]) {
        this.materials = materials;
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
