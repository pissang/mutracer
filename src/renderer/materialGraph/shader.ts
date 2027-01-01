import type MaterialGraph from '../../scene/MaterialGraph.js';
import {normalizeGraph} from './normalize.js';
import type {NormalizedGraph} from './normalize.js';
import type {GraphPlan} from './state.js';
import {graphCompilerBackend} from './tierPolicy.js';
import {flattenGraph} from './flatten.js';
import {materialGraphShaderIR, graphMathShaderIR} from './specialize.js';

/** Browser snapshots and resource identities stop at the shared IR boundary. */
export function materialGraphShader(plan: GraphPlan, frames = true, litEmission = true, world: MaterialGraph[] = [], queue?: import('../wgsl/materialShaderHooks.js').MaterialQueueOptions) {
    // Without graphs only the universal editing interpreter is compiled, so a first graph renders at once.
    if (!plan.key && !plan.shape?.universal && !world.length) return {};
    const indexedValues = !!plan.shape?.universal && graphCompilerBackend() === 'd3d12';
    // Independent coat frames make the second traversal and BSDF costly to
    // compile together. For a shared frame the extra handoff can cost more
    // than an inline walk, especially when glass fills the image.
    if (queue) queue = {...queue, editable: true, splitPair: queue.splitPair || queue.guides === 'pair' && queue.coatFrames};
    const hooks = materialGraphShaderIR((plan.specialized ?? plan.structures).map(flattenGraph), frames, (plan.interpreter ?? !!plan.programs?.size) ? {fixedPrograms: plan.shape?.fixed && Array.from(plan.shape.fixed.values()), terminals: plan.interpreterTerminals ?? [], salt: plan.interpreterSalt, families: plan.interpreterFamilies, directOperands: plan.shape?.interpreter?.directOperands, emission: plan.interpreterEmission, opacity: plan.interpreterOpacity, operandLoop: graphCompilerBackend() === 'd3d12', indexedResults: indexedValues, geometryRegisters: indexedValues, vectorCells: !!plan.shape?.universal && graphCompilerBackend() === 'd3d12', flatPerlin: !!plan.shape?.universal && graphCompilerBackend() === 'd3d12'} : undefined, true, litEmission, world.map(g=>flattenGraph(normalizeGraph(g))), queue);
    if (hooks.graph && plan.shape?.universal && graphCompilerBackend() === 'd3d12') hooks.graph.textureLoop = true;
    return hooks;
}

/** Shared numeric helpers for rendering and UV height baking. */
export function graphMathShader(structures:readonly NormalizedGraph[]) {
    return graphMathShaderIR(structures.map(flattenGraph));
}
