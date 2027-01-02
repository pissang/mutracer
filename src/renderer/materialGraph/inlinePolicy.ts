import {flattenGraph} from './flatten.js';
import {shouldInlineMaterialGraphs} from './inlineGraph.js';
import type {GraphPlan} from './state.js';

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
