import {DEFAULT_REGISTERS, EXTENDED_REGISTERS} from './bytecode.js';
import {deferGraph} from './deferred.js';
import {GRAPH_INSTRUCTION_FLOATS, buildGraphProgram, type GraphProgram} from './interpreter.js';
import type {GraphIR} from './ir.js';

const inlineLimit = 8 * GRAPH_INSTRUCTION_FLOATS;

// Only graphs eligible for queued shading justify extending the packed
// destination field. Keep the normal specialization cutoff elsewhere.
export function sceneGraphProgram(graph: GraphIR) {
    const candidate = deferGraph(graph);
    const result = buildGraphProgram(graph, candidate ? EXTENDED_REGISTERS : DEFAULT_REGISTERS);
    if (candidate && result.program && result.program.surface.instructions.length > inlineLimit) result.program.queuedSurface = graph;
    return result;
}

// Keep the closed program set stable when edits move pressure across the
// register cutoff. Only cheap companions may join the specialized tier:
// arbitrary coverage or emission programs need their existing query runners.
export function fixedProgramTier(programs: (GraphProgram | undefined)[]) {
    if (programs.some(p => !!p?.queuedSurface) && programs.every(p => !p || !!p.queuedSurface ||
        (!p.opacity.instructions.length && !p.emission.instructions.length &&
            p.surface.instructions.length <= inlineLimit))) return 'surface';
    if (programs.some(extendedProgram)) return 'extended';
}

export function extendedProgram(program: GraphProgram | undefined) {
    return !!program && program.registers > DEFAULT_REGISTERS;
}
