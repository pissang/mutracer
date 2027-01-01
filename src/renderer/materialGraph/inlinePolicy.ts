import {flattenGraph} from './flatten.js';
import {graphCategories, type GraphIR} from './ir.js';
import type {GraphPlan} from './state.js';

const maxNodes = 16;
const expensive = new Set(['fractal3d', 'worleynoise2d', 'worleynoise3d', 'cellnoise2d', 'cellnoise3d']);

// Keep divergent dispatch and expensive noise loops out of the trace kernel.
export function shouldInlineMaterialGraphs(structures: readonly GraphIR[]): boolean {
    if (structures.length !== 1) return false;
    const {nodes} = structures[0];
    if (!nodes.length || nodes.length > maxNodes * 5) return false;
    for (let i = 0; i < nodes.length; i += 5) {
        if (expensive.has(graphCategories[nodes[i]])) return false;
    }
    return true;
}

export function canInlineGraphPlan(plan: GraphPlan): boolean {
    if (plan.shape?.universal || plan.structures.length !== 1) return false;
    const fixed = plan.shape?.fixed;
    const specialized = plan.specialized ?? plan.structures;
    if (fixed?.size) {
        if (fixed.size !== 1 || specialized.length) return false;
        const graph = fixed.values().next().value?.queuedSurface;
        return !!graph && shouldInlineMaterialGraphs([graph]);
    }
    return !plan.interpreter && !plan.programs?.size && shouldInlineMaterialGraphs(specialized.map(flattenGraph));
}
