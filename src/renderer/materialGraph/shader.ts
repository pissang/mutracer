import {canInlineGraphPlan} from './inlinePolicy.js';
import type {MaterialQueueOptions} from '../wgsl/materialShaderHooks.js';
import type MaterialGraph from '../../scene/MaterialGraph.js';
import {normalizeGraph} from './normalize.js';
import type {NormalizedGraph} from './normalize.js';
import type {GraphPlan} from './state.js';
import {graphCompilerBackend} from '../shaderCompilePolicy.js';
import {flattenGraph} from './flatten.js';
import {materialGraphShaderIR, graphMathShaderIR} from './specialize.js';

/** Browser snapshots and resource identities stop at the shared IR boundary. */
export function materialGraphShader(plan: GraphPlan, frames = true, litEmission = true, world: MaterialGraph[] = [],
    queue?: MaterialQueueOptions, inline = !queue && canInlineGraphPlan(plan)) {
    // Without graphs only the universal editing interpreter is compiled, so a first graph renders at once.
    if (!plan.key && !plan.shape?.universal && !world.length) return {};
    const openQueue = !!queue && !!plan.shape?.universal;
    const indexedValues = !!plan.shape?.universal && graphCompilerBackend() === 'd3d12';
    // Independent coat frames make the second traversal and BSDF costly to
    // compile together. For a shared frame the extra handoff can cost more
    // than an inline walk, especially when glass fills the image.
    // An open evaluator must accept UV, normal and tangent inputs that
    // were absent when the first graph was installed.
    if (queue) queue = {...queue, editable: true, compactHit: openQueue ? false : queue.compactHit,
        splitPair: queue.splitPair || queue.guides === 'pair' && queue.coatFrames};
    const interpreter = (plan.interpreter ?? !!plan.programs?.size) ? {
        extendedRegisters: plan.shape?.universal, inlineFixed: inline, openQueue,
        fixedPrograms: plan.shape?.fixed && Array.from(plan.shape.fixed.values()),
        terminals: plan.interpreterTerminals ?? [], salt: plan.interpreterSalt, families: plan.interpreterFamilies,
        directOperands: plan.shape?.interpreter?.directOperands, emission: plan.interpreterEmission, opacity: plan.interpreterOpacity,
        operandLoop: graphCompilerBackend() === 'd3d12', indexedResults: indexedValues && !openQueue, geometryRegisters: indexedValues,
        vectorCells: indexedValues, flatPerlin: indexedValues
    } : undefined;
    const hooks = materialGraphShaderIR((plan.specialized ?? plan.structures).map(flattenGraph), frames, interpreter,
        true, litEmission, world.map(g => flattenGraph(normalizeGraph(g))), queue);
    if (hooks.deferred) hooks.queuedQueries = true;
    if (hooks.graph && indexedValues) hooks.graph.textureLoop = true;
    return hooks;
}

/** Shared numeric helpers for rendering and UV height baking. */
export function graphMathShader(structures:readonly NormalizedGraph[]) {
    return graphMathShaderIR(structures.map(flattenGraph));
}
