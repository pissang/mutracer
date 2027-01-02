import {MaterialGraphState, graphShaderKey, setGraphCompiler, type GraphPlan, type PlanBase} from '../../src/renderer/materialGraph/state.js';
import {GraphVariants} from '../../src/renderer/materialGraph/variants.js';
import {GraphCompileCalibration, type GraphCompileObservation, type GraphCompilerBackend} from '../../src/renderer/shaderCompilePolicy.js';

export interface GraphInstallEvent {at: number; shaderKey: string; specialized: number; interpreted: number}
interface Options {
    tier?: 'auto' | 'specialized' | 'interpreter';
    salt?: number;
    compileBackend?: GraphCompilerBackend;
    editingBudget?: number;
    onInstall?: (event: GraphInstallEvent) => void;
    onCompile?: (sample: GraphCompileObservation) => void;
}

// Force a single implementation for bytecode comparisons and the scaling benchmark.
export class TestGraphState extends MaterialGraphState {
    constructor(private options: Options) {
        super();
        if (options.salt) this.variants = new GraphVariants(options.salt);
    }
    protected override selectShape(base: PlanBase) {
        const {tier} = this.options;
        if (!tier || tier === 'auto') return super.selectShape(base);
        const shape = this.variants.scene(base, this.interpreterAvailable && tier === 'interpreter');
        return shape.fixed ? this.variants.shape(shape.specialized, shape.interpreter) : shape;
    }
    protected override get editingBudget() { return this.options.editingBudget ?? super.editingBudget; }
    override editingPlan(ready?: (plan: GraphPlan) => boolean, warmFixed = false) {
        if (this.options.tier && this.options.tier !== 'auto') return;
        const {compileBackend} = this.options;
        if (compileBackend && this.calibration.backend !== compileBackend) this.calibration = new GraphCompileCalibration(compileBackend);
        return super.editingPlan(ready, warmFixed);
    }
    override install(plan: GraphPlan, revision: number) {
        if (!super.install(plan, revision)) return false;
        const interpreted = plan.programs?.size ?? 0;
        this.options.onInstall?.({at: performance.now(), shaderKey: graphShaderKey(plan), specialized: plan.structures.length - interpreted, interpreted});
        return true;
    }
    override observeCompile(plan: GraphPlan, totalBytes: number, ms: number, overlapMs: number) {
        const sample = super.observeCompile(plan, totalBytes, ms, overlapMs);
        this.options.onCompile?.(sample);
        return sample;
    }
}

export function configureGraphCompiler(options?: Options) {
    setGraphCompiler(options ? () => new TestGraphState(options) : undefined);
}
